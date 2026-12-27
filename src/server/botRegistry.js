// ─────────────────────────────────────────────────────────────────────────────
// botRegistry.js — in-memory bot + coordinator registry, per-user start locks,
// and instance factories (BotEngine / MultiStrategyCoordinator).
// Extracted from server/app.js so route wiring stays readable.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const cfg = require("../config/env");
const BotEngine = require("#modules/trading/application/BotEngine.js");
const AdaptiveStrategyEngine = require("#modules/trading/application/AdaptiveStrategyEngine.js");
const MultiStrategyCoordinator = require("#modules/trading/application/MultiStrategyCoordinator.js");
const AccountCoordinator = require("#modules/trading/domain/AccountCoordinator.js");
const { mergeBotStartOverrides } = require("#modules/trading/services/botConfigMerge.js");
const { createExchangeClient } = require("#infra/exchange/index.js");
const db = require("#infra/db/database.js");
const { resolveDryRunStrategies } = require("#config/dryRunNewsStrategy.js");
const { pairClassifier } = require("#infra/classification/PairClassifier.js");

// ── Bot Management (In-Memory) ─────────────────────────────────────────────
// Namespace by userId untuk mencegah cross-user leak.
// Key: `${userId}:${symbol}` → BotEngine instance
const botsMap = {};

// Koordinator margin per user (#5): semua bot milik user yang sama berbagi SATU
// akun exchange, jadi mereka berbagi satu AccountCoordinator agar total margin
// lintas-bot tidak melebihi anggaran (anti over-commit / likuidasi).
const coordinatorsMap = {}; // userId -> AccountCoordinator

function getCoordinator(userId) {
  if (!coordinatorsMap[userId]) {
    coordinatorsMap[userId] = new AccountCoordinator({
      userId,
      maxAccountUtilization:  cfg.maxAccountUtilization  ?? 0.8,
      maxConcurrentPositions: cfg.maxConcurrentPositions ?? 0,
      // Batas kerugian harian AGREGAT lintas-bot (#5). Default 6% > per-bot 4%,
      // memberi ruang tapi mencegah akumulasi 3×4%=12% di satu akun.
      maxAccountDailyLossPct: parseFloat(process.env.MAX_ACCOUNT_DAILY_LOSS_PCT) || 0.06,
    });
  }
  return coordinatorsMap[userId];
}

// ── Per-user START mutex (BUG-FIX-03) ──────────────────────────────────────
// "Start All" menembak N POST /start serentak. Tanpa serialisasi, tiap request
// membaca committedMargin SEBELUM request lain sempat reserve → semua lolos gate
// (TOCTOU) lalu reserve bareng → akun over-allocate (utilisasi 536%). Mutex per
// user men-serialisasi bagian kritis "refresh equity → gate → reserve" sehingga
// reservasi bot ke-1 sudah terlihat oleh bot ke-2. Hanya bagian itu yang dikunci
// (cepat); start engine yang lambat tetap berjalan paralel di latar belakang.
const startLocks = new Map(); // userId -> Promise (lock saat ini)

async function acquireStartLock(userId) {
  while (startLocks.get(userId)) {
    try { await startLocks.get(userId); } catch { /* lock sebelumnya selesai */ }
  }
  let release;
  const held = new Promise((r) => { release = r; });
  startLocks.set(userId, held);
  return () => { startLocks.delete(userId); release(); };
}

function makeKey(userId, symbol) {
  return `${userId}:${symbol}`;
}

function getBot(userId, symbol) {
  return botsMap[makeKey(userId, symbol)] || null;
}

function getAllBots(userId) {
  const prefix = `${userId}:`;
  return Object.entries(botsMap)
    .filter(([key]) => key.startsWith(prefix))
    .map(([, instance]) => instance);
}

// Hapus instance BotEngine dari memori (dipakai saat ganti strategi / edit config
// / delete bot). Bot wajib sudah stopped sebelum dipanggil; sebagai pengaman kita
// tetap stop() bila masih running agar tidak ada interval/loop yatim.
function removeBotInstance(userId, symbol) {
  const key = makeKey(userId, symbol);
  const existing = botsMap[key];
  if (!existing) return false;
  try {
    if (existing.getState().running) existing.stop();
  } catch { /* abaikan — yang penting instance dilepas */ }
  delete botsMap[key];
  return true;
}

/** Hentikan & buang semua BotEngine in-memory user (dipakai saat ganti exchange). */
function stopAllUserBotsInMemory(userId) {
  const prefix = `${userId}:`;
  for (const [key, instance] of Object.entries(botsMap)) {
    if (!key.startsWith(prefix)) continue;
    try {
      if (instance.getState?.().running) instance.stop();
    } catch { /* abaikan */ }
    const sym = instance.config?.symbol ?? key.slice(prefix.length);
    removeBotInstance(userId, sym);
  }
  delete coordinatorsMap[userId];
}

/**
 * EMERGENCY: stop & drop EVERY in-memory BotEngine across ALL users (admin
 * Stop-All — ADMIN-BE-05). Mirrors stopAllUserBotsInMemory but platform-wide.
 * Returns { stopped, failed } counts. Engine.stop() handles position close-out.
 */
function stopAllBotsInMemory() {
  let stopped = 0, failed = 0;
  const userIds = new Set();
  for (const [key, instance] of Object.entries(botsMap)) {
    userIds.add(key.split(":")[0]);
    try {
      if (instance.getState?.().running) { instance.stop(); stopped++; }
    } catch { failed++; }
  }
  for (const key of Object.keys(botsMap)) delete botsMap[key];
  for (const uid of userIds) delete coordinatorsMap[uid];
  return { stopped, failed };
}

function createBotInstance(userId, symbol, configOverrides = {}) {
  const key = makeKey(userId, symbol);
  const existing = botsMap[key];
  if (existing) {
    // Kembalikan instance yang ada bila sedang running atau dalam proses start
    const st = existing.getState();
    if (st.running || st.starting) {
      if (configOverrides.botId) existing.config.botId = configOverrides.botId;
      return existing;
    }

    // Bot berhenti → recreate dengan kredensial terbaru (user bisa ganti API key)
    delete botsMap[key];
  }
  // PAIR-TIER override juga untuk engine tunggal (legacy/non-multi).

  // → bump tier dinamis. Tanpa metrics → klasifikasi tier dasar (backward-compatible).
  // Diekstrak agar tidak ikut ter-spread ke config BotEngine.
  const { pairMetrics: _pairMetrics, ...engineOverrides } = configOverrides;

  // CoinGecko proxy/stale/skor di ambang tier), size & SL diperlakukan satu
  // tingkat lebih konservatif sampai data membaik. Backtest tak terpengaruh
  // (selalu Jalur 1 / confidence tinggi) — gate ini murni safety net live.
  const _singlePair = pairClassifier.applyConfidenceGate(
    pairClassifier.classify(symbol, _pairMetrics || null)
  );
  if (_singlePair.gated) {
    console.warn(`[PairTier] ${symbol}: confidence ${_singlePair.confidence} < gate — sizing bumped one notch conservative (tier ${_singlePair.tier}, path ${_singlePair.dataPath})`);
  }
  const bot = new BotEngine({
    symbol,
    botKey:      key,
    coordinator: getCoordinator(userId), // koordinasi margin lintas-bot (#5)
    pairTier:                   _singlePair.tier,
    pairSlMultiplier:           _singlePair.paramOverrides.slMultiplier,
    pairPositionSizeAdjustment: _singlePair.paramOverrides.positionSizeAdjustment,

    // regimeFilterRequired, dll) ke engine agar gating tier benar-benar aktif.
    tierOverrides:              { tier: _singlePair.tier, ..._singlePair.paramOverrides },
    ...engineOverrides,
    // SELALU set userId (defense-in-depth): tanpa ini, openSession membuat
    // bot_sessions.user_id NULL → getTrades (INNER JOIN s.user_id) menyembunyikan
    // trade dari History. Bug ini muncul di jalur auto-resume yang lupa meneruskan
    // userId. Di-set TERAKHIR agar tak bisa ter-override configOverrides.
    userId,
  });
  botsMap[key] = bot;
  return bot;
}

/**
 * Hitung leverage adaptif berdasarkan equity akun — user tidak perlu pikirkan,
 * bot auto-scale leverage agar lolos min-notional untuk akun kecil & aman untuk akun besar.
 * @param {boolean} dryRun
 * @param {string} exchangeType
 * @param {string} apiKey
 * @param {string} apiSecret
 * @param {string} passphrase
 * @returns {Promise<number>} leverage tier (1–5)
 */
async function getAdaptiveLeverage(dryRun, exchangeType, apiKey, apiSecret, passphrase) {
  let equity;

  if (dryRun) {
    // Dry run: gunakan virtual balance dari env (default $1000)
    equity = parseFloat(process.env.DRY_RUN_VIRTUAL_BALANCE) || 1000;
  } else {
    // Live: fetch real equity dari exchange
    try {
      const client = createExchangeClient(exchangeType, { apiKey, apiSecret, passphrase });
      const balance = await client.getBalance("USDT");
      equity = balance?.equity || balance?.available || 0;
    } catch (err) {
      // Fallback jika exchange error: gunakan modal minimum (konservatif)
      equity = 100;
    }
  }

  // Tier leverage berdasarkan equity — lolos min-notional kecil, safe untuk besar
  if (equity < 100)      return 5;  // Akun sangat kecil: max leverage
  if (equity < 1000)     return 3;  // Akun kecil: moderate leverage
  if (equity < 10000)    return 2;  // Akun menengah: low leverage
  return 1;                          // Akun besar: no leverage (capital preservation)
}

/**
 * Buat instance MultiStrategyCoordinator untuk satu koin (fitur Auto Multi-Strategy
 * Execution per Coin). Koordinator ini disimpan di botsMap pada slot yang sama
 * dengan BotEngine sehingga route/WS memperlakukannya identik (getState/start/stop).
 *
 * @param {string} userId
 * @param {string} symbol
 * @param {Object} opts  — { strategies[], capital, dryRun, apiKey, apiSecret, passphrase, botId }
 * @returns {Promise<MultiStrategyCoordinator>}
 */
async function createMultiStrategyInstance(userId, symbol, opts = {}) {
  const key = makeKey(userId, symbol);
  const existing = botsMap[key];
  if (existing) {
    const st = existing.getState();
    if (st.running || st.starting) return existing;
    // Stop instance SEBELUM delete untuk cleanup interval + listener. Saat interval
    // tetap jalan setelah delete, memori bocor: engine terus tick di memory tanpa ada
    // yang mengarahkan state. Ini penyebab utama OOM-leak saat re-create coordinator.
    try { await existing.stop(); } catch (e) { console.warn(`[Cleanup] stop ${symbol} gagal: ${e.message}`); }
    delete botsMap[key];
  }

  const accountCoordinator = getCoordinator(userId);
  const effectiveStrategies = resolveDryRunStrategies(opts.strategies, opts.dryRun);

  // Klasifikasi tier pair → ambil override SL & ukuran posisi (lihat engineConfig).

  // → bump tier dinamis. Tanpa metrics → klasifikasi tier dasar (backward-compatible).

  // multi-strategy agar kedua entry point live konsisten.
  const _pairClass = pairClassifier.applyConfidenceGate(
    pairClassifier.classify(symbol, opts.pairMetrics || null)
  );
  if (_pairClass.gated) {
    console.warn(`[PairTier] ${symbol}: confidence ${_pairClass.confidence} < gate — sizing bumped one notch conservative (tier ${_pairClass.tier}, path ${_pairClass.dataPath})`);
  }
  const _pairOverrides = {
    tier:                   _pairClass.tier,
    slMultiplier:           _pairClass.paramOverrides.slMultiplier,
    positionSizeAdjustment: _pairClass.paramOverrides.positionSizeAdjustment,
  };

  // filter, SL komponen-C VOLATILE) di tiap AdaptiveStrategyEngine.
  const _tierOverrides = { tier: _pairClass.tier, ..._pairClass.paramOverrides };

  // SATU ccxt client dipakai bersama oleh ke-4 engine pada koin/akun ini. TANPA ini,
  // tiap engine (4 per koin) memuat cache market exchange-nya sendiri — Binance ~2000
  // market × blob `info` = ~5–15MB per client. 4× per koin × N koin = ratusan MB
  // duplikat → penyumbang UTAMA OOM. Karena ke-4 engine berbagi user+symbol+exchange+
  // akun yang sama, mereka aman berbagi satu client (rate-limiter pun jadi 1 antrian
  // → tekanan API berkurang). `stop()` tidak menutup client, jadi sibling tak terganggu.
  const sharedExchangeClient = createExchangeClient(opts.exchangeType || "bitget", {
    apiKey:        opts.apiKey,
    apiSecret:     opts.apiSecret,
    apiPassphrase: opts.passphrase,
  });

  // engineFactory di-INJECT ke koordinator → satu AdaptiveStrategyEngine per strategi,
  // berbagi AccountCoordinator + kredensial user. cfg dari koordinator sudah berisi
  // strategyKey/capital/dryRun/botKey/groupKey.
  const engineFactory = (strategyKey, cfg2) => {
    const strategyDbOverrides = mergeBotStartOverrides({
      dbConfigOverrides: opts.configOverrides,
      strategyKey,
      explicit: {},
    });
    const eng = new AdaptiveStrategyEngine({
      ...cfg2,
      ...strategyDbOverrides,
      coordinator: accountCoordinator,
      exchangeType: opts.exchangeType || "bitget",
      apiKey:      opts.apiKey,
      apiSecret:   opts.apiSecret,
      passphrase:  opts.passphrase,
      botId:       opts.botId,
    });
    // Ganti client per-engine (baru dibuat, market BELUM dimuat = nyaris gratis)
    // dengan client bersama → cache market dimuat SEKALI per koin, bukan 4×.
    eng.client = sharedExchangeClient;
    return eng;
  };

  // Leverage adaptif berdasarkan equity akun — user tinggal pilih koin & running,
  // leverage otomatis adjust (akun kecil 5×, besar 1×). Lolos min-notional untuk
  // akun kecil (BTC min-size 0.001 butuh leverage jika equity < $100), aman untuk
  // akun besar (leverage rendah = jarak likuidasi jauh dari SL). Position size tetap
  // dibatasi riskPerTrade per-strategi; risk tidak berubah, hanya notional yang scale.
  const sharedLeverage = await getAdaptiveLeverage(
    opts.dryRun,
    opts.exchangeType || "bitget",
    opts.apiKey,
    opts.apiSecret,
    opts.passphrase
  );

  const coordinator = new MultiStrategyCoordinator({
    userId,
    symbol,
    strategies:   effectiveStrategies,
    totalCapital: opts.capital,
    engineFactory,
    accountCoordinator,
    dryRun:       opts.dryRun,
    conflictMode: process.env.MULTI_STRATEGY_CONFLICT_MODE || "skip",
    engineConfig: {
      botId:        opts.botId,
      // Exchange creds in engineConfig so coordinator can make a single pre-flight
      // balance + leverage call instead of N calls (one per engine).
      exchangeType: opts.exchangeType || "bitget",
      apiKey:       opts.apiKey,
      apiSecret:    opts.apiSecret,
      passphrase:   opts.passphrase,
      // Leverage konservatif (min lintas-strategi) yang di-set sekali per-symbol.
      leverage:     sharedLeverage,
      // PAIR-TIER override: SL/posisi disesuaikan tier pair (VOLATILE 1.5×SL/0.6×size,
      // STABLE 1.1×/0.9×, LIQUID 1×/1×). Diklasifikasi di sini agar SELALU aktif baik
      // dari start manual maupun auto-resume (sebelumnya hanya dihitung di route start
      // lalu dibuang → override tidak pernah benar-benar diterapkan ke trade).
      pairTier:                   _pairOverrides.tier,
      pairSlMultiplier:           _pairOverrides.slMultiplier,
      pairPositionSizeAdjustment: _pairOverrides.positionSizeAdjustment,
      tierOverrides:              _tierOverrides,
      // Cap account-wide posisi terbuka per-tier (per-tier account open-position cap).
      // Diteruskan ke TIAP AdaptiveStrategyEngine → gate _checkAccountOpenCap aktif
      // utk jalur multi-strategi (semua engine berbagi user → cap dihitung dari DB).
      maxAccountOpenPositions: opts.maxAccountOpenPositions ?? 0,
      // Delisted / outside allowlist: monitor SL/TP only.
      legacyMonitorOnly: opts.legacyMonitorOnly === true,
      // tpMode + Grok Confirm dari bot DB — override strat.tpMode (mis. TM default partial
      // tapi user pilih TP Full di UI). Sebelumnya tidak diteruskan → UI "TP Full" tapi
      // engine tetap partial close (+1R/+2R).
      tpMode:                    opts.tpMode ?? "full",
      grokConfirmEnabled:        opts.grokConfirmEnabled ?? false,
      grokConfirmTpAdjust:       opts.grokConfirmTpAdjust ?? true,
      grokConfirmTpBandPct:      opts.grokConfirmTpBandPct,
      grokConfirmTpRejectAction: opts.grokConfirmTpRejectAction,
    },
    // Race-to-confirm: max 1 posisi terbuka per koin (PRD §9.2).
    // Override via env MULTI_STRATEGY_MAX_POSITIONS_PER_COIN hanya untuk debugging.
    maxPositionsPerCoin: parseInt(process.env.MULTI_STRATEGY_MAX_POSITIONS_PER_COIN, 10) || 1,
    // Inject DB → canEnter pakai DB sebagai sumber kebenaran tunggal (cap menghormati
    // SEMUA posisi terbuka termasuk orphan, bukan hanya state engine live).
    db,
  });

  botsMap[key] = coordinator;
  return coordinator;
}

module.exports = {
  botsMap,
  getCoordinator,
  acquireStartLock,
  makeKey,
  getBot,
  getAllBots,
  removeBotInstance,
  stopAllUserBotsInMemory,
  stopAllBotsInMemory,
  createBotInstance,
  getAdaptiveLeverage,
  createMultiStrategyInstance,
};
