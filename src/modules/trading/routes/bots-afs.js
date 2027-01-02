// Updated bots-afs.js to use passed-in helper functions and support userId filtering

module.exports = function createBotsRouter(helpers) {
  const { getBot, getAllBots, createBotInstance, createMultiStrategyInstance, removeBotInstance, sharedClient, getCoordinator, acquireStartLock } = helpers;
  // Fallback no-op lock bila helper tidak di-inject (mis. unit test router lama).
  const _acquireStartLock = typeof acquireStartLock === "function"
    ? acquireStartLock
    : async () => () => {};
  const express = require("express");
  const router = express.Router();
  const { asyncHandler } = require("../../../shared/middleware/errorHandler");
  const {
    validateBotStartInput,
    validateSymbolFormat,
    validateSymbolParam,
  } = require("../../../shared/middleware/validation");
  const { isAllowedSymbol, ALLOWED_SYMBOLS } = require("../../../shared/constants/allowedSymbols");
  const { forceCloseOpenTrades } = require("../services/forceCloseOpenTrades");
  // PrismaClient bersama (satu instance untuk seluruh proses) — lihat prismaClient.js
  const prisma = require("../../../infrastructure/db/prismaClient");
  const AuthService = require("../../auth/services/AuthService");
  const { decrypt, isEncrypted } = require("../../../infrastructure/security/crypto");
  const { getUserBotLogs, deleteUserBotLogs } = require("../../../infrastructure/db/botLogRepository");
  const { assertStrategyAllowed, getStrategyEntitlements, getTierStrategies, getUserTier, shouldAutoEnableGrokConfirm, getGrokConfirmEntitlement } = require("../../users/services/entitlement");
  // Cap account-wide posisi terbuka per-tier (fix meter "8/4").
  const { getMaxConcurrentPositions, getMaxActiveBots, getTierConfig } = require("../../../core/risk-engine/tierConfig");
  const { ingressNormalizeStrategyKey, isPortfolioStrategy, isRetiredStrategy } = require("../../../config/strategyKeyNormalizer");
  const {
    DRY_RUN_NEWS_STRATEGY_KEY,
    DRY_RUN_COMPONENT_STRATEGIES,
    isDryRunMode, forSymbol,
  } = require("../../../config/dryRunNewsStrategy");
  const { mergeBotStartOverrides } = require("../services/botConfigMerge");
  const db = require("../../../infrastructure/db/database");
  const envCfg = require("../../../config/env");
  const { getMarginPolicy } = require("../../../config/marginPolicy");
  const { inversePnlBtc } = require("../../../core/execution-engine/coinMargin");

  // Feature flag: Auto Multi-Strategy Execution per Coin. Default ON untuk staging
  // dry-run (TASK 4.3), OFF di production via MULTI_STRATEGY_ENABLED=false.
  const MULTI_STRATEGY_ENABLED = process.env.MULTI_STRATEGY_ENABLED !== "false";

  // ── Patch middleware/domain (Quantara Patch v1.0) ──────────────────────────
  const { strategyGuard, strategyProblem } = require("../../../shared/middleware/strategyGuard");
  const { strategyChangeLimiter, emergencyStopConfirmGuard } = require("../../../shared/middleware/strategyRateLimiter");
  const { analyzeStrategyFit } = require("../../../core/analytics-engine/strategyAnalysis");
  const { getMarketSnapshot, getPairTierMetrics } = require("../../research/services/MarketSnapshotService");
  const { issueConfirmToken, DEFAULT_MAX_AGE_MS } = require("../../../infrastructure/security/confirmToken");
  const { createBotOpLock } = require("../../../shared/middleware/botOpLock");
  // SEC-002 GAP1: satu lock dibagi start+stop agar start & stop untuk bot yang
  // sama juga saling-eksklusif, bukan hanya start vs start.
  const botOpLock = createBotOpLock();
  // PAIR-TIER-05: pair classification for strategy override + VOLATILE guard
  const { pairClassifier } = require("../../../infrastructure/classification/PairClassifier");

  // Decrypt value dari DB (toleran terhadap plaintext lama)
  function safeDecrypt(value) {
    if (!value) return null;
    return isEncrypted(value) ? decrypt(value) : value;
  }

  async function dryRunTierStrategyProblem(userId, strategyKey, symbol) {
    const allowed = forSymbol(await getTierStrategies(userId, "dry"), symbol);
    if (allowed.includes(strategyKey)) return null;
    const tier = await getUserTier(userId).catch(() => null);
    return {
      status: 403,
      body: {
        ok: false,
        statusCode: 403,
        code: "STRATEGY_TIER_LOCKED",
        message: `Strategi ${strategyKey} tidak terbuka pada tier dry-run kamu${tier ? ` (${tier})` : ""}.`,
        currentTier: tier,
      },
    };
  }

  /** Mirror BotEngine.getState() — unrealized PnL per posisi dari mark price. */
  function calcPositionUnrealizedPL(position, markPrice) {
    if (position.unrealizedPL && position.unrealizedPL !== 0) return position.unrealizedPL;
    if (!markPrice || !position.entry) return 0;
    const sz = position.remainingSize || position.size || 0;
    if (position.marginModel === "coin_m" || position.marginUnit === "BTC") {
      return inversePnlBtc(position.side, position.entry, markPrice, sz);
    }
    return position.side === "LONG"
      ? (markPrice - position.entry) * sz
      : (position.entry - markPrice) * sz;
  }

  function sumUnrealizedPnL(positions) {
    return positions.reduce((s, p) => s + (p.unrealizedPL || 0), 0);
  }

  /**
   * Enforce per-tier hard cap on total bots (running + configured/stopped).
   * @param {string} userId
   * @param {{ isNewBot?: boolean }} [opts]
   * @returns {Promise<{ ok: true, cap: number, count: number, tier: string } | { ok: false, cap: number, count: number, tier: string, message: string }>}
   */
  async function assertBotCap(userId, { isNewBot = true } = {}) {
    let tier;
    try {
      tier = await getUserTier(userId);
    } catch (_e) {
      tier = "FOUNDRY";
    }
    const cap = getMaxActiveBots(tier);
    const count = await prisma.bot.count({ where: { userId, symbol: { in: ALLOWED_SYMBOLS } } });
    if (isNewBot && count >= cap) {
      const label = getTierConfig(tier)?.label ?? tier;
      return {
        ok: false,
        cap,
        count,
        tier,
        message:
          `Batas bot tier ${label} tercapai (${count}/${cap}). ` +
          `Hapus bot yang tidak dipakai atau upgrade tier untuk menambah bot.`,
      };
    }
    return { ok: true, cap, count, tier };
  }

  async function fetchMarkPrice(symbol) {
    if (!sharedClient?.getTicker) return null;
    try {
      const ticker = await sharedClient.getTicker(symbol);
      return ticker?.last > 0 ? ticker.last : null;
    } catch {
      return null;
    }
  }

  function enrichPositionsWithUnrealized(positions, markPrice) {
    return positions.map(p => ({
      ...p,
      unrealizedPL: calcPositionUnrealizedPL(p, markPrice),
    }));
  }

  /**
   * Gabungkan record DB dengan state live (BotEngine ATAU MultiStrategyCoordinator).
   * `openTradesMap` (opsional): Map symbol→trades hasil 1 query getOpenTradesByUser,
   * agar GET /bots tidak fan-out N query ke pool (1 per bot). Bila tidak diberikan,
   * fallback query per-symbol (dipakai endpoint single-bot).
   */
  async function mergeBotWithLiveState(userId, botRecord, openTradesMap = null, tierStrategies = [], closedPnlMap = null) {
    // Posisi terbuka dari DB = sumber kebenaran yang BERTAHAN lintas restart proses
    // & warm-up engine. Dipakai sebagai fallback agar sebuah posisi terbuka TIDAK
    // pernah menghilang dari kartu hanya karena instance in-memory belum sempat
    // dipulihkan (auto-resume) atau masih warm-up. Inilah akar bug "open posisi
    // muncul/hilang antar hard-refresh": sebelumnya posisi 100% bergantung pada
    // keberadaan instance live yang tidak stabil saat server habis restart.
    async function readDbOpenPositions(enrichUnrealized = false) {
      try {
        const dbTrades = openTradesMap
          ? (openTradesMap.get(botRecord.symbol) || [])
          : await db.getOpenTradesBySymbol(botRecord.symbol, userId);
        const positions = dbTrades.map(t => ({
          id:          t.order_id || `db_${t.id}`,
          dbId:        t.id,
          side:        t.side,
          entry:       t.entry_price,
          sl:          t.sl,
          tp:          t.tp,
          size:        t.size ?? 0,
          openTime:    new Date(t.open_time).getTime(),
          atr:         t.atr,
          restoredFrom: t.session_id,
        }));
        if (!enrichUnrealized || positions.length === 0) return positions;
        const markPrice = await fetchMarkPrice(botRecord.symbol);
        return enrichPositionsWithUnrealized(positions, markPrice);
      } catch { return []; /* non-critical — fall back to empty */ }
    }

    // Tier pair (LIQUID/STABLE/VOLATILE) — di-expose agar FE bisa menampilkan
    // klasifikasi NYATA dari bot user (bukan cache FE yang ephemeral).
    const pc = pairClassifier.classify(botRecord.symbol);
    const pairTier = pc.tier;
    const pairRiskLevel = pc.riskLevel;

    const instance = getBot(userId, botRecord.symbol);
    if (instance) {
      const live = instance.getState();
      // Running instance: use live strategyGroup. If single-strategy engine (no multiStrategy),
      // fall back to tierStrategies so the card shows the tier count even if the in-memory
      // instance is a legacy BotEngine (will be upgraded on next restart).
      const liveSg = live.strategyGroup ?? botRecord.strategyGroup ?? [];
      const effectiveSg = liveSg.length > 0
        ? liveSg
        : [];
      // Posisi: utamakan live (sudah di-enrich unrealizedPL/mark). Bila engine baru
      // warm-up & belum memuat posisinya, fallback ke DB → posisi tetap tampil.
      const livePositions = Array.isArray(live.openPositions) ? live.openPositions : [];
      const openPositions = livePositions.length > 0
        ? livePositions
        : await readDbOpenPositions(true);
      const unrealizedPnL = livePositions.length > 0
        ? (live.unrealizedPnL ?? sumUnrealizedPnL(openPositions))
        : sumUnrealizedPnL(openPositions);
      return {
        ...botRecord,
        ...live,
        id:          botRecord.id,
        botId:       botRecord.symbol,
        running:     botRecord.running ? live.running : false,
        starting:    botRecord.running ? (live.starting ?? false) : false,
        strategyKey: botRecord.strategyKey,
        // Modal SELALU dari DB (yang dikonfigurasi user). getState() melaporkan
        // `capital` versi engine (mis. per-strategi / agregat) yang bisa BERBEDA
        // antar warm-up vs cold → menimpa nilai DB & menimbulkan kedip $250 ↔ $1000
        // antar refresh. Kunci ke `botRecord.capital` agar Modal & denominator ROI
        // stabil dan identik di semua tampilan (dashboard, kartu bot, risk panel).
        capital:      botRecord.capital,
        startCapital: botRecord.capital,
        pairTier,
        pairRiskLevel,
        openPositions,
        openTradeCount: openPositions.length,
        unrealizedPnL,
        params: {
          // Single-strategy engine punya `instance.config`; MultiStrategyCoordinator
          // tidak (config-nya per-engine) → pakai leverage efektif dari getState (`live`).
          leverage:     instance.config?.leverage ?? live.leverage ?? null,
          riskPerTrade: instance.config?.riskPerTrade ?? null,
        },
        strategyGroup: effectiveSg,
        multiStrategy: live.multiStrategy || effectiveSg.length > 1,
      };
    }
    // Stopped / belum-resume: DB authoritative. Posisi terbuka tetap diambil dari DB
    // agar bot yang running=true (menunggu auto-resume) tetap menampilkan posisinya.
    const openPositions = await readDbOpenPositions(true);
    const unrealizedPnL = sumUnrealizedPnL(openPositions);
    const dbSg = botRecord.dryRun && botRecord.strategyGroup?.length
      ? forSymbol(tierStrategies, botRecord.symbol)
      : (botRecord.strategyGroup || []).filter(key => !isRetiredStrategy(key));
    const historicalPnL = closedPnlMap ? (closedPnlMap.get(botRecord.symbol) ?? 0) : 0;
    return {
      ...botRecord,
      botId:          botRecord.symbol,
      running:        false,
      starting:       !!botRecord.running,
      capital:        botRecord.capital,
      startCapital:   botRecord.capital,
      pairTier,
      pairRiskLevel,
      openPositions,
      openTradeCount: openPositions.length,
      closedTrades:   botRecord.totalTrades ?? 0,
      totalPnL:       historicalPnL,
      unrealizedPnL,
      strategyGroup:  dbSg,
      multiStrategy:  dbSg.length > 1,
    };
  }

  /**
   * GET /api/v1/bots
   * List all bots for current user
   */
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const userId = req.userId;

      const bots = await prisma.bot.findMany({
        where: { userId, symbol: { in: ALLOWED_SYMBOLS } },
        select: {
          id: true,
          symbol: true,
          capital: true,
          capitalPerStrategy: true,
          strategyKey: true,
          strategyGroup: true,
          dryRun: true,
          tpMode: true,
          running: true,
          startedAt: true,
          totalTrades: true,
          winningTrades: true,
          losingTrades: true,
        },
      });

      // Satu query untuk SEMUA posisi terbuka user → hindari N query (1 per bot)
      // yang bisa menyedot pool koneksi saat banyak bot & start serentak.
      let openTradesMap = new Map();
      try { openTradesMap = await db.getOpenTradesByUser(userId); }
      catch { /* non-critical — mergeBot fallback ke array kosong */ }

      // Batch-fetch historical closed PnL per symbol so stopped bots show real ROI.
      let closedPnlMap = new Map();
      try { closedPnlMap = await db.getClosedPnlByUser(userId); }
      catch { /* non-critical — stopped bots show 0 pnl as fallback */ }

      // Fetch tier strategies ONCE for this user (for stopped bots with empty strategyGroup).
      // This ensures legacy bots with strategyGroup=[] display the correct tier count.
      let tierStrategies = [];
      if (MULTI_STRATEGY_ENABLED) {
        try { tierStrategies = await getTierStrategies(userId, "dry"); } catch (_) {}
      }

      res.json({
        ok: true,
        count: bots.length,
        bots: await Promise.all(bots.map(b => mergeBotWithLiveState(userId, b, openTradesMap, tierStrategies, closedPnlMap))),
      });
    })
  );

  /**
   * GET /api/v1/bots/logs
   * Semua log bot user (gabungan, kronologis) — untuk hydrate FE setelah refresh
   */
  router.get(
    "/logs",
    asyncHandler(async (req, res) => {
      const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
      const logs  = await getUserBotLogs(req.userId, limit, ALLOWED_SYMBOLS);

      res.json({ ok: true, count: logs.length, logs });
    })
  );

  /**
   * DELETE /api/v1/bots/logs
   * Hapus semua log bot milik user dari DB — dipanggil saat user klik "Clear Logs".
   */
  router.delete(
    "/logs",
    asyncHandler(async (req, res) => {
      const count = await deleteUserBotLogs(req.userId);
      res.json({ ok: true, deleted: count });
    })
  );

  /**
   * GET /api/v1/bots/margin-budget
   * Real-time account budget info untuk FE form. Menampilkan equity dari exchange,
   * anggaran aman (80%), margin yang sudah terpakai bot lain, dan sisa tersedia.
   * Dipakai untuk warning user + validasi sebelum klik "START BOT".
   *
   * Response:
   * {
   *   accountEquity: 58.28,
   *   maxUtilization: 0.8,
   *   totalBudget: 46.63,
   *   committed: { BTCUSDT: 0 },
   *   remaining: 46.63,
   *   minimumForLeverage2x: { BTCUSDT: 47.47 }
   * }
   */
  router.get(
    "/margin-budget",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const coordinator = getCoordinator(userId);
      const snap = coordinator.snapshot();

      // Per-tier account open-position cap (fix meter "8/4"): resolusi tier user →
      // cap, agar FE punya DENOMINATOR sebenarnya (4/8/12/16), bukan hardcoded 4.
      // Diresolusi langsung di sini supaya benar walau belum ada bot yang start
      // (coordinator.maxAccountOpenPositions masih 0). Fallback FOUNDRY(4) bila error.
      let maxConcurrentPositions;
      let maxActiveBots;
      let botCount = null;
      let marginPolicy = getMarginPolicy("bitget");
      try {
        const connectedExchange = await require("../services/ExchangeService").getConnectedExchange(userId);
        marginPolicy = getMarginPolicy(connectedExchange || "bitget");
        const tier = await getUserTier(userId);
        maxConcurrentPositions = getMaxConcurrentPositions(tier);
        maxActiveBots = getMaxActiveBots(tier);
        botCount = await prisma.bot.count({ where: { userId, symbol: { in: ALLOWED_SYMBOLS } } });
      } catch (_e) {
        maxConcurrentPositions = getMaxConcurrentPositions(undefined);
        maxActiveBots = getMaxActiveBots(undefined);
      }
      // openCount = jumlah posisi terbuka NYATA dari DB (sumber kebenaran tunggal,
      // bukan reservations.size). Best-effort: gagal → null (FE jatuh ke agregat state).
      let openCount = null;
      try {
        openCount = await db.countOpenTradesByUser(userId, null);
      } catch (_e) { /* biarkan null — fail-open utk display */ }

      // Hitung minimum margin per pair (leverage 2x, SL=1.5×ATR, asumsi ATR% pasar)
      // Diperhitungkan dari: margin = (notional) / leverage = (price × size) / 2
      // Untuk user, kami estimasi dengan asumsi size minimum per pair + ATR% rata-rata
      const minMarginEstimate = {
        BTCUSDT: 47.47,  // ~0.001 BTC × $47,000 / 2x leverage
      };

      // Breakdown committed per symbol dari reservations
      const committedBySymbol = {};
      for (const [, r] of coordinator.reservations) {
        if (r.symbol && r.margin) {
          committedBySymbol[r.symbol] = (committedBySymbol[r.symbol] || 0) + r.margin;
        }
      }

      res.json({
        ok: true,
        accountEquity: snap.accountEquity,
        maxUtilization: snap.maxAccountUtilization,
        totalBudget: snap.budget,
        committed: committedBySymbol,
        remaining: snap.budget - snap.committedMargin,
        minimumForLeverage2x: minMarginEstimate,
        // Cap account-wide posisi terbuka per-tier + jumlah terbuka NYATA (DB).
        maxConcurrentPositions,
        openCount,
        maxActiveBots,
        botCount,
        marginPolicy,
      });
    })
  );

  /**
   * Analisis kondisi market + rekomendasi strategi.
   * Ditaruh SEBELUM "/:symbol" agar tidak tertangkap route generik.
   *
   * Auth: required (authMiddleware di app.js). IDOR-safe: bot di-query dengan
   * filter userId; market data sendiri bersifat publik sehingga analisis tetap
   * bisa berjalan walau user belum membuat bot untuk simbol ini.
   */
  router.get(
    "/:symbol/strategy-analysis",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;

      // IDOR check: hanya bot milik user ini yang dipakai untuk currentStrategy
      const bot = await prisma.bot.findFirst({
        where:  { symbol, userId },
        select: { id: true, strategyKey: true, symbol: true },
      });
      const currentStrategy = bot?.strategyKey ?? "NONE";

      const snapshot = await getMarketSnapshot(sharedClient, symbol, {
        emaFast: 9, emaSlow: 21,
        rsiPeriod: 14, atrPeriod: 14,
        bbPeriod: 20, bbStdDev: 2,
        htfInterval: "1h",
      });

      if (!snapshot) {
        return res.status(500).json({
          ok: false,
          statusCode: 500,
          message: "Gagal mengambil data market untuk analisis.",
        });
      }

      const analysis = analyzeStrategyFit({ ...snapshot, symbol }, currentStrategy);
      return res.json(analysis);
    })
  );

  /**
   * GET /api/v1/bots/:symbol/confirm-token  (TASK 3.5 — Security)
   * Terbitkan token konfirmasi HMAC berumur pendek untuk force-close.
   * Client mengirim token ini kembali pada POST /:symbol/stop { forceClose, confirm, confirmToken }.
   * Ditaruh sebelum "/:symbol" agar tidak tertangkap route generik.
   */
  router.get(
    "/:symbol/confirm-token",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const token = issueConfirmToken({ symbol: req.params.symbol, userId: req.userId });
      res.json({ ok: true, confirmToken: token, expiresInMs: DEFAULT_MAX_AGE_MS });
    })
  );

  /**
   * GET /api/v1/bots/:symbol
   * Get bot status
   */
  router.get(
    "/:symbol",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;

      const bot = await prisma.bot.findUnique({
        where: {
          userId_symbol: { userId, symbol },
        },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      const instance = getBot(userId, symbol);
      const merged   = await mergeBotWithLiveState(userId, bot);

      res.json({
        ok: true,
        symbol,
        ...merged,
        config: bot,
        state:  instance ? instance.getState() : {},
      });
    })
  );

  /**
   * POST /api/v1/bots/:symbol
   * Create (or reconfigure) a bot without starting it.
   * Bot appears as Stopped in the card list. Use POST /:symbol/start to start it.
   */
  router.post(
    "/:symbol",
    validateSymbolParam,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const {
        capital,
        dryRun,
        tpMode: tpModeRaw,
        strategyKey: explicitStrategyKey,
      } = req.body;

      const cap = Number(capital);
      if (!Number.isFinite(cap) || cap <= 0) {
        return res.status(400).json({ ok: false, message: "capital must be a positive number" });
      }

      const tpMode = tpModeRaw === "partial" ? "partial" : "full";
      const isLive = !isDryRunMode(dryRun);
      const mode   = isLive ? "live" : "dry";
      const useMulti = MULTI_STRATEGY_ENABLED && !explicitStrategyKey;

      let strategies;
      if (useMulti) {
        strategies = forSymbol(await getTierStrategies(userId, mode), symbol);
        if (!strategies.length) {
          return res.status(400).json({
            ok: false,
            message: `Tier kamu belum punya strategi yang siap untuk mode ${mode}.`,
          });
        }
      } else {
        const strategyKey = ingressNormalizeStrategyKey(
          explicitStrategyKey || "AF_BOS_DISPLACEMENT",
          { source: "bots-afs.create", mode: isLive ? "live" : "dry" },
        );
        const problem = strategyProblem(strategyKey, !isLive, symbol);
        if (problem) return res.status(403).json({ ok: false, ...problem });
        try {
          if (isLive) await assertStrategyAllowed(userId, strategyKey);
        } catch (e) {
          return res.status(e.status || 403).json(e.body || { ok: false, message: e.message });
        }
        if (!isLive && strategyKey !== DRY_RUN_NEWS_STRATEGY_KEY
          && !DRY_RUN_COMPONENT_STRATEGIES.includes(strategyKey)) {
          return res.status(400).json({
            ok: false,
            statusCode: 400,
            message: `Strategi dry-run tidak dikenal: ${strategyKey}.`,
            code: "DRY_RUN_STRATEGY_INVALID",
          });
        }
        if (!isLive) {
          const tierProblem = await dryRunTierStrategyProblem(userId, strategyKey, symbol);
          if (tierProblem) return res.status(tierProblem.status).json(tierProblem.body);
        }
        strategies = [strategyKey];
      }

      // Don't overwrite a running bot's config from this endpoint.
      const existing = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });
      if (existing?.running) {
        return res.status(409).json({
          ok: false,
          message: `Bot ${symbol} sedang berjalan. Hentikan dulu sebelum mengubah konfigurasi.`,
        });
      }

      // Per-tier bot cap — hanya saat menambah bot BARU (upsert simbol baru).
      if (!existing) {
        const capVerdict = await assertBotCap(userId, { isNewBot: true });
        if (!capVerdict.ok) {
          return res.status(403).json({
            ok: false,
            statusCode: 403,
            message: capVerdict.message,
            maxActiveBots: capVerdict.cap,
            botCount: capVerdict.count,
            tier: capVerdict.tier,
          });
        }
      }

      const capitalPerStrategy = !isLive
        ? cap
        : (useMulti ? cap / strategies.length : 0);
      const totalCapital = !isLive
        ? Number((cap * strategies.length).toFixed(2))
        : cap;

      const botData = {
        strategyKey:        strategies[0],
        strategyGroup:      useMulti ? strategies : [],
        capitalPerStrategy,
        capital:            totalCapital,
        dryRun:             !isLive,
        tpMode,
        running:            false,
      };

      const bot = await prisma.bot.upsert({
        where:  { userId_symbol: { userId, symbol } },
        update: botData,
        create: {
          userId,
          symbol,
          ...botData,
          grokConfirmEnabled: await shouldAutoEnableGrokConfirm(userId),
        },
      });

      await AuthService.logAction(
        userId, "BOT_CREATED", "bot", bot.id, req.ip, req.headers["user-agent"]
      ).catch(() => {});

      res.status(201).json({ ok: true, message: `Bot ${symbol} created`, bot });
    })
  );

  /**
   * POST /api/v1/bots/:symbol/start
   * Start a bot.
   *
   * Allowlist applies to *new* bots only. Existing bots on delisted symbols
   * (e.g. GRASSUSDT after the 5-coin cut) may start in legacyMonitorOnly mode
   * so SL/TP can be monitored / positions wound down.
   */
  router.post(
    "/:symbol/start",
    validateSymbolFormat,
    botOpLock,
    validateBotStartInput,
    strategyGuard,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const { capital, dryRun } = req.body;
      // tpMode: "full" (default) | "partial" — dikontrol FE per bot
      const tpModeRaw = req.body.tpMode;
      const tpMode = tpModeRaw === "partial" ? "partial" : "full"; // whitelist
      // FE lama mengirim strategyKey; FE baru (multi-strategy) tidak. Bedakan keduanya.
      const requestedStrategy = req.body.strategyKey;
      // Read the existing bot before choosing the execution mode. When the FE
      // omits dryRun, the persisted bot mode remains authoritative.
      let bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });
      const effectiveDryRun = dryRun !== undefined
        ? isDryRunMode(dryRun)
        : (bot?.dryRun ?? true);
      const mode = effectiveDryRun ? "dry" : "live";
      const legacyMonitorOnly = !isAllowedSymbol(symbol);

      const savedKey = ingressNormalizeStrategyKey(bot?.strategyKey, { source: "bots-afs.start", mode });
      if (!requestedStrategy && !bot?.strategyGroup?.length && isRetiredStrategy(savedKey)) {
        return res.status(409).json({ ok: false, code: "STRATEGY_RETIRED",
          message: "Strategi bot ini sudah dihapus. Pilih strategi aktif sebelum memulai." });
      }
      const savedSingle = !bot?.strategyGroup?.length && isPortfolioStrategy(savedKey);
      const explicitStrategyKey = requestedStrategy || (savedSingle ? savedKey : null);
      // ── Tentukan jalur eksekusi: multi-strategy (otomatis dari tier) vs legacy ──
      // Multi aktif bila flag ON DAN FE tidak memilih strategi manual. Ini
      // berlaku untuk dry-run dan live.
      const useMulti = MULTI_STRATEGY_ENABLED && !explicitStrategyKey;

      let strategies;
      if (useMulti) {
        strategies = forSymbol(await getTierStrategies(userId, mode), symbol);
        if (!strategies.length) {
          return res.status(400).json({
            ok: false,
            statusCode: 400,
            message: `Tier kamu belum punya strategi yang siap dijalankan pada mode ${mode}.`,
          });
        }
      } else {
        // Legacy: entitlement check untuk strategi tunggal yang dipilih.
        const strategyKey = ingressNormalizeStrategyKey(explicitStrategyKey || "AF_BOS_DISPLACEMENT", {
          source: "bots-afs.start",
          mode: effectiveDryRun ? "dry" : "live",
        });
        const problem = strategyProblem(strategyKey, effectiveDryRun, symbol);
        if (problem) return res.status(403).json({ ok: false, ...problem });
        if (effectiveDryRun && strategyKey !== DRY_RUN_NEWS_STRATEGY_KEY && !DRY_RUN_COMPONENT_STRATEGIES.includes(strategyKey)) {
          return res.status(400).json({ ok: false, code: "DRY_RUN_STRATEGY_INVALID", message: "Strategi dry-run tidak dikenal." });
        }
        if (effectiveDryRun) {
          const tierProblem = await dryRunTierStrategyProblem(userId, strategyKey, symbol);
          if (tierProblem) return res.status(tierProblem.status).json(tierProblem.body);
        }
        try {
          if (!effectiveDryRun) await assertStrategyAllowed(userId, strategyKey);
        } catch (e) {
          return res.status(e.status).json(e.body);
        }
        strategies = [strategyKey];
      }

      // ── PAIR-TIER-05: classify pair → filter + merge tier overrides ──────────
      // v2.0 Hybrid Score: hitung HV30 + ATR%14 + liquidityRatio + beta/rank dari
      // candle harian + CoinGecko, lalu sertakan ke classify(). Non-fatal: bila
      // gagal/null → classify jatuh ke tier rank/static (backward-compatible).
      const pairMetrics = await getPairTierMetrics(sharedClient, symbol).catch(() => null);

      // proxy / static fallback) berarti sizing satu tingkat lebih konservatif.
      const pairClass = pairClassifier.applyConfidenceGate(
        pairClassifier.classify(symbol, pairMetrics)
      );
      if (pairClass.gated) {
        console.warn(`[PairTier] ${symbol}: confidence ${pairClass.confidence} < gate — sizing bumped one notch conservative (tier ${pairClass.tier}, path ${pairClass.dataPath})`);
      }
      const tierOverrides = pairClass.paramOverrides;

      // Block strategies the classifier itself marks blocked for this tier (AC-PAIR-04).
      // Legacy delisted symbols: skip — start is monitor-only (no new entries).
      if (!effectiveDryRun && !legacyMonitorOnly && pairClass.blockedStrategies.length) {
        const blockedStrategies = strategies.filter(s => pairClass.blockedStrategies.includes(s));
        if (blockedStrategies.length) {
          // Allow if user explicitly chose a strategy (legacy path) and it's MR
          if (!useMulti || blockedStrategies.length === strategies.length) {
            return res.status(400).json({
              ok: false,
              statusCode: 400,
              message: `${symbol} adalah pair ${pairClass.tier}. Strategi ${blockedStrategies.join(", ")} diblokir — hanya ${pairClass.recommendedStrategies.join(", ")} yang diizinkan untuk pasangan berisiko ini.`,
              pairTier: pairClass.tier,
              blockedStrategies,
              allowedStrategies: pairClass.recommendedStrategies,
            });
          }
          // Filter out blocked strategies for multi mode
          strategies = strategies.filter(s => !pairClass.blockedStrategies.includes(s));
          if (!strategies.length) {
            return res.status(400).json({
              ok: false,
              code: "NO_PAIR_ELIGIBLE_STRATEGY",
              message: `${symbol} tidak memiliki strategi yang tersedia untuk mode live pada tier ${pairClass.tier}.`,
              pairTier: pairClass.tier,
              blockedStrategies,
              allowedStrategies: pairClass.recommendedStrategies,
            });
          }
        }
      }

      // Build strategy warning if pair tier is not LIQUID
      let strategyWarning = pairClass.tier !== "LIQUID"
        ? `${symbol} adalah pair ${pairClass.tier} (risiko ${pairClass.riskLevel}). SL diperlebar ${tierOverrides.slMultiplier}×, ukuran posisi dikurangi ke ${Math.round(tierOverrides.positionSizeAdjustment * 100)}%.`
        : null;
      if (legacyMonitorOnly) {
        strategyWarning = `${symbol} di luar allowlist platform — mode monitor-only (tidak buka posisi baru). Tutup posisi lalu hapus bot.`;
      }

      const requestedCapital = Number(capital);
      const hasRequestedCapital = Number.isFinite(requestedCapital) && requestedCapital > 0;
      const storedTotalCapital = Number(bot?.capital);
      const storedStrategyCount = Math.max(1, bot?.strategyGroup?.length || 1);
      const storedPerStrategyCapital = Number(bot?.capitalPerStrategy);
      const defaultCapital = effectiveDryRun ? 1000 : 500;
      const requestedTotalCapital = hasRequestedCapital
        ? requestedCapital
        : (Number.isFinite(storedTotalCapital) && storedTotalCapital > 0 ? storedTotalCapital : defaultCapital);
      const capitalPerStrategy = effectiveDryRun
        ? (hasRequestedCapital
          ? requestedCapital
          : (Number.isFinite(storedPerStrategyCapital) && storedPerStrategyCapital > 0
            ? storedPerStrategyCapital
            : requestedTotalCapital / storedStrategyCount))
        : requestedTotalCapital / strategies.length;
      const totalCapital = effectiveDryRun
        ? Number((capitalPerStrategy * strategies.length).toFixed(2))
        : requestedTotalCapital;

      if (legacyMonitorOnly && !bot) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "Symbol not allowed",
          code: "SYMBOL_NOT_ALLOWED",
          errors: [`Supported symbols: ${ALLOWED_SYMBOLS.join(", ")}`],
        });
      }

      // Per-tier bot cap — hanya saat start akan membuat bot BARU.
      if (!bot) {
        const capVerdict = await assertBotCap(userId, { isNewBot: true });
        if (!capVerdict.ok) {
          return res.status(403).json({
            ok: false,
            statusCode: 403,
            message: capVerdict.message,
            maxActiveBots: capVerdict.cap,
            botCount: capVerdict.count,
            tier: capVerdict.tier,
          });
        }
      }

      const botData = {
        // strategyKey[0] disimpan untuk backward-compat (kolom lama tetap terisi).
        strategyKey:        strategies[0],
        strategyGroup:      useMulti ? strategies : [],
        capitalPerStrategy: effectiveDryRun || useMulti ? capitalPerStrategy : 0,
        dryRun:             effectiveDryRun,
        tpMode,
      };

      const grokAuto = await shouldAutoEnableGrokConfirm(userId);

      // Create if doesn't exist
      if (!bot) {
        bot = await prisma.bot.create({
          data: {
            userId,
            symbol,
            capital: totalCapital,
            ...botData,
            grokConfirmEnabled: grokAuto,
          },
        });
      } else {
        bot = await prisma.bot.update({
          where: { userId_symbol: { userId, symbol } },
          data: {
            capital: totalCapital,
            ...botData,
            ...(grokAuto && !bot.grokConfirmEnabled ? { grokConfirmEnabled: true } : {}),
          },
        });
      }

      // ── Resolve exchange + credentials (dibutuhkan gate margin & start) ──────
      const { getExchangeCredentials } = require("../services/userExchange");
      const { getConnectedExchange } = require("../services/ExchangeService");
      const connectedExchange = await getConnectedExchange(userId);
      const publicPortfolio = effectiveDryRun && !useMulti && isPortfolioStrategy(strategies[0]);
      const creds = publicPortfolio ? null : await getExchangeCredentials(userId, connectedExchange || "bitget");

      const decryptedApiKey     = creds?.apiKey;
      const decryptedApiSecret  = creds?.apiSecret;
      const decryptedPassphrase = creds?.apiPassphrase;
      const exchangeType = (connectedExchange || "bitget").toLowerCase();

      if (!publicPortfolio && (!decryptedApiKey || !decryptedApiSecret)) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "API Key exchange belum dikonfigurasi. Tambahkan di Settings → API Keys.",
        });
      }

      if (!publicPortfolio && exchangeType === "okx" && !decryptedPassphrase) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "OKX memerlukan passphrase API key. Tambahkan di Settings → API Keys.",
        });
      }


      // Bagian kritis ini DI-SERIALISASI per user (mutex) supaya reservasi bot
      // ke-1 sudah terlihat oleh bot ke-2 saat "Start All" (anti TOCTOU). Isinya:
      //  (1) refresh equity dari balance (cache TTL + backoff). FAIL-CLOSED bila
      //      tidak terbaca — JANGAN arm bot "buta" (ini akar utilisasi 536%).
      //  (2) gate footprint MODAL PENUH (canStartBot), bukan capital/leverage yang
      //      mengecilkan footprint 5× dan meloloskan over-allocation.
      //  (3) reserve modal lebih awal (idempotent) agar start berikutnya melihat;
      //      reservasi margin RIIL per posisi menggantikannya saat entry.
      if (!bot.dryRun) {
        const { getCachedBalance } = require("../services/balanceCache");
        const coordinator = getCoordinator(userId);
        const exName = exchangeType.charAt(0).toUpperCase() + exchangeType.slice(1);
        const unlock = await _acquireStartLock(userId);
        try {
          let equity = 0;
          let balanceSnapshot = null;
          try {
            const bal = await getCachedBalance(userId, exchangeType, {
              apiKey: decryptedApiKey, apiSecret: decryptedApiSecret, apiPassphrase: decryptedPassphrase,
            }, {
              coin: getMarginPolicy(exchangeType).settlementCoin,
              prepareMargin: exchangeType === "bitget",
            });
            balanceSnapshot = bal;
            equity = (bal?.equity > 0 ? bal.equity : bal?.available) || 0;
          } catch (e) {
            if (e?.code === "COIN_M_NOT_READY" || e?.code === "BTC_COLLATERAL_NOT_READY") {
              return res.status(503).json({
                ok: false,
                statusCode: 503,
                code: e.code,
                message: "Bitget belum siap memakai BTC sebagai margin Coin-M. Ubah akun ke UTA, aktifkan izin Account/Trade pada API key, dan pastikan kontrak BTCUSD_CM tersedia, lalu coba lagi.",
              });
            }
            return res.status(503).json({
              ok: false,
              statusCode: 503,
              message: `Tidak bisa memulai bot ${symbol} sekarang — balance ${exName} belum terbaca (kemungkinan rate-limit exchange). Coba lagi beberapa detik lagi.`,
            });
          }
          if (!(equity > 0)) {
            return res.status(503).json({
              ok: false,
              statusCode: 503,
              message: `Tidak bisa memulai bot ${symbol} — equity akun ${exName} terbaca $0. Pastikan saldo mencukupi lalu coba lagi.`,
            });
          }
          const marginPolicy = getMarginPolicy(exchangeType);
          const referencePrice = marginPolicy.marginModel === "coin_m"
            ? ((Number(balanceSnapshot?.equityUsd) > 0 && Number(equity) > 0)
              ? Number(balanceSnapshot.equityUsd) / Number(equity)
              : Number(process.env.BITGET_COIN_M_REFERENCE_PRICE) || 100_000)
            : null;
          coordinator.setMarginContext({
            marginModel: marginPolicy.marginModel,
            marginUnit: marginPolicy.marginUnit,
            capitalInputUnit: marginPolicy.marginModel === "coin_m" ? "USD" : marginPolicy.marginUnit,
            referencePrice,
          });
          coordinator.setAccountEquity(equity, { unit: marginPolicy.marginUnit });

          const capitalUnit = marginPolicy.marginModel === "coin_m" ? "USD" : marginPolicy.marginUnit;
          const verdict = coordinator.canStartBot({ capital: bot.capital, capitalUnit, exceptSymbol: symbol });
          if (!verdict.ok) {
            return res.status(400).json({
              ok: false,
              statusCode: 400,
              message: `Margin akun tidak cukup untuk start bot ${symbol}. ${verdict.reason}. ` +
                       `Kurangi modal, stop bot lain, atau top up balance ${exName}.`,
              available: verdict.remaining,
                required: verdict.requiredMargin ?? bot.capital,
                requiredUnit: marginPolicy.marginUnit,
            });
          }

          // Reserve lebih awal — di bawah lock — agar start serentak saling lihat.
          if (useMulti) {
            coordinator.reserveGroup(userId, symbol, strategies, bot.capital, { capitalUnit });
          } else {
            coordinator.reserve(`${userId}:${symbol}`, {
              symbol,
              margin: coordinator.capitalToMargin(bot.capital, capitalUnit),
            });
          }
        } finally {
          unlock();
        }
      }

      // ── Per-tier account open-position cap (fix meter "8/4") ─────────────────
      // Resolusi tier user → cap JUMLAH posisi terbuka serentak lintas-akun, lalu:
      //  (a) set di coordinator agar dilaporkan ke FE (denominator meter),
      //  (b) teruskan ke engine config → gate BotEngine._checkAccountOpenCap aktif.
      // Gate ini INDEPENDEN dari anggaran margin (canStartBot/reserveGroup) — tidak
      // mengganggunya. Fail-safe: tier tak terbaca → fallback FOUNDRY(4), bukan unlimited.
      let accountOpenCap;
      try {
        accountOpenCap = getMaxConcurrentPositions(await getUserTier(userId));
      } catch (_e) {
        accountOpenCap = getMaxConcurrentPositions(undefined); // FOUNDRY fallback
      }
      getCoordinator(userId).setMaxAccountOpenPositions(accountOpenCap);

      // Semua validasi start lulus — baru persist running=true (hindari zombie
      // running di DB bila API key / margin gate gagal).
      bot = await prisma.bot.update({
        where: { userId_symbol: { userId, symbol } },
        data:  { running: true, startedAt: new Date() },
      });

      // Create or get instance — koordinator multi-strategi ATAU engine tunggal legacy.
      const instance = useMulti
        ? await createMultiStrategyInstance(userId, symbol, {
            strategies,
            capital:    bot.capital,
            dryRun:     bot.dryRun,
            tpMode:     bot.tpMode ?? "full",
            botId:      bot.id,
            configOverrides: bot.configOverrides,
            exchangeType,
            apiKey:     decryptedApiKey,
            apiSecret:  decryptedApiSecret,
            passphrase: decryptedPassphrase,
            pairMetrics,
            maxAccountOpenPositions: accountOpenCap,
            legacyMonitorOnly,
            grokConfirmEnabled:        bot.grokConfirmEnabled ?? false,
            grokConfirmTpAdjust:       bot.grokConfirmTpAdjust ?? true,
            grokConfirmTpBandPct:      bot.grokConfirmTpBandPct ?? undefined,
            grokConfirmTpRejectAction: bot.grokConfirmTpRejectAction ?? undefined,
          })
        : createBotInstance(userId, symbol, mergeBotStartOverrides({
            dbConfigOverrides: bot.configOverrides,
            strategyKey: bot.strategyKey,
            explicit: {
              capital:     bot.capital,
              strategyKey: bot.strategyKey,
              dryRun:      bot.dryRun,
              tpMode:      bot.tpMode ?? "full",
              botId:       bot.id,
              userId,
              exchangeType,
              apiKey:      decryptedApiKey,
              apiSecret:   decryptedApiSecret,
              passphrase:  decryptedPassphrase,
              pairMetrics,
              maxAccountOpenPositions: accountOpenCap,
              legacyMonitorOnly,
              grokConfirmEnabled:        bot.grokConfirmEnabled ?? false,
              grokConfirmTpAdjust:       bot.grokConfirmTpAdjust ?? true,
              grokConfirmTpBandPct:      bot.grokConfirmTpBandPct ?? undefined,
              grokConfirmTpRejectAction: bot.grokConfirmTpRejectAction ?? undefined,
            },
          }));

      const instState = instance.getState();

      if (!instState.running && !instState.starting) {
        // Fire startup in background — respond 202 immediately so FE is never blocked
        // by exchange network calls (getBalance × N + setLeverage × N).
        // instance.start() sets state.starting = true synchronously before its first
        // await, so concurrent requests for the same symbol see it immediately.
        const startPromise = instance.start();

        res.status(202).json({
          ok: true,
          message: `Bot ${symbol} starting...`,
          symbol,
          config: bot,
          appliedTierAdjustments: {
            pairTier:    pairClass.tier,
            riskLevel:   pairClass.riskLevel,
            ...tierOverrides,
          },
          strategyWarning,
        });

        startPromise
          .then(() =>
            AuthService.logAction(userId, "BOT_START", "bot", bot.id, req.ip, req.headers["user-agent"]).catch(() => {})
          )
          .catch(async (err) => {
            console.error(`[bot-start:${symbol}] startup gagal: ${err.message}`);

            // gagal sebelum bot sempat entry → kalau tidak, anggaran "tersedot" hantu.
            if (!bot.dryRun) {
              try {
                const coordinator = getCoordinator(userId);
                if (useMulti) coordinator.releaseGroup(userId, symbol);
                else coordinator.release(`${userId}:${symbol}`);
              } catch { /* ignore */ }
            }
            try {
              await prisma.bot.update({
                where: { userId_symbol: { userId, symbol } },
                data:  { running: false },
              });
            } catch { /* ignore rollback failure */ }
          });

        return;
      }

      // Already running or starting — acknowledge without re-starting
      res.json({
        ok: true,
        message: `Bot ${symbol} started`,
        symbol,
        config: bot,
        appliedTierAdjustments: {
          pairTier:    pairClass.tier,
          riskLevel:   pairClass.riskLevel,
          ...tierOverrides,
        },
        strategyWarning,
      });
    })
  );

  /**
   * POST /api/v1/bots/:symbol/stop
   * Stop a bot
   */
  router.post(
    "/:symbol/stop",
    validateSymbolFormat,
    botOpLock,
    emergencyStopConfirmGuard,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const forceClose = Boolean(req.body?.forceClose);

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      // Stop instance if running OR still starting.
      // CRITICAL: a bot started via the 202 background path is `starting` (not yet
      // `running`) for the duration of warm-up. If we only stopped `running` bots, a
      // Stop All issued during warm-up would skip instance.stop() entirely — the
      // coordinator would finish starting in the background and keep ticking (zombie)
      // while DB says stopped, then push running=true back to the FE over WS. Stopping
      // on `starting` too guarantees stop() actually halts the engine/coordinator.
      const instance = getBot(userId, symbol);
      let flatten = { closed: 0, failed: 0, reasons: [] };

      if (forceClose && instance) {
        // Close in-memory positions while engine still has client/price context.
        flatten = await forceCloseOpenTrades({ userId, symbol, instance });
      }

      if (instance) {
        const st = instance.getState();
        if (st.running || st.starting) {
          await instance.stop();
        }
      }

      if (forceClose) {
        // Catch DB orphans (stopped bot / positions restored only in DB).
        const rest = await forceCloseOpenTrades({ userId, symbol, instance: null });
        flatten = {
          closed: flatten.closed + rest.closed,
          failed: flatten.failed + rest.failed,
          reasons: [...flatten.reasons, ...rest.reasons],
        };
      }

      // Update DB
      await prisma.bot.update({
        where: { userId_symbol: { userId, symbol } },
        data: {
          running: false,
          stoppedAt: new Date(),
        },
      });

      // Log action
      await AuthService.logAction(
        userId,
        forceClose ? "BOT_FORCE_CLOSE" : "BOT_STOP",
        "bot",
        bot.id,
        req.ip,
        req.headers["user-agent"]
      );

      res.json({
        ok: true,
        message: forceClose
          ? `Bot ${symbol} stopped — force-closed ${flatten.closed} position(s)`
          : `Bot ${symbol} stopped`,
        symbol,
        forceClose,
        flatten,
      });
    })
  );

  /**
   * POST /api/v1/bots/:symbol/strategy
   * Change bot strategy
   */
  router.post(
    "/:symbol/strategy",
    validateSymbolFormat,
    strategyChangeLimiter,
    strategyGuard,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const { strategyKey } = req.body;

      // TASK 3.3: pada flow Multi-Strategy per Coin, strategi ditentukan otomatis
      // dari tier — pemilihan manual tidak relevan lagi. Saat fitur aktif, endpoint
      // ini di-DEPRECATE (410 Gone). Saat flag OFF, tetap berfungsi (legacy) namun
      // menandai Deprecation agar klien lama bisa bermigrasi.
      if (MULTI_STRATEGY_ENABLED) {
        return res.status(410).json({
          ok: false,
          statusCode: 410,
          message: "Pemilihan strategi manual sudah tidak didukung. Strategi kini berjalan otomatis sesuai tier kamu.",
          code: "STRATEGY_SELECTION_DEPRECATED",
        });
      }
      res.setHeader("Deprecation", "true");

      if (!strategyKey || typeof strategyKey !== "string") {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "strategyKey required",
        });
      }

      // Entitlement check
      const canonicalKey = ingressNormalizeStrategyKey(strategyKey, {
        source: "bots-afs.strategy",
        mode: "live",
      });
      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      const problem = strategyProblem(canonicalKey, bot.dryRun, symbol);
      if (problem) return res.status(403).json({ ok: false, ...problem });
      if (bot.dryRun && canonicalKey !== DRY_RUN_NEWS_STRATEGY_KEY
        && !DRY_RUN_COMPONENT_STRATEGIES.includes(canonicalKey)) {
        return res.status(400).json({ ok: false, code: "DRY_RUN_STRATEGY_INVALID", message: "Strategi tidak tersedia untuk Dry Run." });
      }
      if (bot.dryRun) {
        const tierProblem = await dryRunTierStrategyProblem(userId, canonicalKey, symbol);
        if (tierProblem) return res.status(tierProblem.status).json(tierProblem.body);
      }
      try {
        if (!bot.dryRun) await assertStrategyAllowed(userId, canonicalKey);
      } catch (e) {
        return res.status(e.status).json(e.body);
      }

      // Bot yang RUNNING tidak boleh ganti strategi secara live: hanya field
      // strategyKey yang berubah, sedangkan signalType/interval/indikator di
      // BotEngine sudah ter-resolve saat construct → strategi baru tidak benar2
      // aktif (bug hot-swap). Wajib stop dulu; start berikutnya akan rebuild
      // BotEngine dengan config strategi yang benar.
      const liveInstance = getBot(userId, symbol);
      if (liveInstance && liveInstance.getState().running) {
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          message: "Hentikan bot terlebih dahulu sebelum mengganti strategi.",
          code: "BOT_RUNNING",
        });
      }

      // Update strategy in DB
      const oldGroupCount = Math.max(1, bot.strategyGroup?.length || 1);
      const dryCapitalPerStrategy = Number(bot.capitalPerStrategy) > 0
        ? Number(bot.capitalPerStrategy)
        : Number(bot.capital || 500) / oldGroupCount;
      const updated = await prisma.bot.update({
        where: { userId_symbol: { userId, symbol } },
        data: {
          strategyKey: canonicalKey,
          strategyGroup: [],
          capital: bot.dryRun ? dryCapitalPerStrategy : bot.capital,
          capitalPerStrategy: bot.dryRun ? dryCapitalPerStrategy : 0,
        },
      });

      // Buang instance lama (stopped) agar start berikutnya membangun BotEngine
      // baru dengan signalType/interval/indikator strategi yang dipilih.
      if (removeBotInstance) removeBotInstance(userId, symbol);

      // Log action
      await AuthService.logAction(
        userId,
        "STRATEGY_CHANGE",
        "bot",
        bot.id,
        req.ip,
        req.headers["user-agent"]
      );

      res.json({
        ok: true,
        message: `Strategy changed to ${updated.strategyKey}`,
        symbol,
        strategyKey: updated.strategyKey,
      });
    })
  );

  /**
   * PATCH /api/v1/bots/:symbol/config
   * Edit konfigurasi bot (strategyKey dan/atau capital). Hanya saat bot STOPPED.
   * Mendukung bagian "Edit" dari CRUD bot. IDOR-safe (userId scoped).
   */
  router.patch(
    "/:symbol/config",
    validateSymbolFormat,
    strategyGuard,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const { strategyKey, capital, tpMode, grokConfirmEnabled, grokConfirmTpAdjust, grokConfirmTpBandPct, grokConfirmTpRejectAction } = req.body ?? {};

      if (
        strategyKey === undefined && capital === undefined && tpMode === undefined &&
        grokConfirmEnabled === undefined && grokConfirmTpAdjust === undefined &&
        grokConfirmTpBandPct === undefined && grokConfirmTpRejectAction === undefined
      ) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "Tidak ada perubahan. Kirim strategyKey, capital, tpMode, dan/atau grokConfirm*.",
        });
      }

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });
      if (!bot) {
        return res.status(404).json({ ok: false, statusCode: 404, message: "Bot not found" });
      }

      // Wajib stopped — ubah config bot live berbahaya (posisi & state).
      const liveInstance = getBot(userId, symbol);
      if (liveInstance && liveInstance.getState().running) {
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          message: "Hentikan bot terlebih dahulu sebelum mengubah konfigurasi.",
          code: "BOT_RUNNING",
        });
      }

      const data = {};

      // Refresh grouped paper bots from the strategies unlocked by the current tier.
      if (bot.dryRun && bot.strategyGroup?.length) {
        const group = forSymbol(await getTierStrategies(userId, "dry"), symbol);
        data.strategyKey = group[0];
        data.strategyGroup = [...group];
      }

      // Validasi strategyKey (entitlement per tier) bila dikirim
      if (strategyKey !== undefined) {
        if (typeof strategyKey !== "string" || !strategyKey) {
          return res.status(400).json({ ok: false, statusCode: 400, message: "strategyKey tidak valid" });
        }
        const canonicalKey = ingressNormalizeStrategyKey(strategyKey, {
          source: "bots-afs.config",
          mode: bot.dryRun ? "dry" : "live",
        });
        const problem = strategyProblem(canonicalKey, bot.dryRun, symbol);
        if (problem) return res.status(403).json({ ok: false, ...problem });
        if (bot.dryRun && canonicalKey !== DRY_RUN_NEWS_STRATEGY_KEY
          && !DRY_RUN_COMPONENT_STRATEGIES.includes(canonicalKey)) {
          return res.status(400).json({
            ok: false,
            statusCode: 400,
            message: `Strategi ${canonicalKey} tidak tersedia untuk Dry Run.`,
            code: "DRY_RUN_STRATEGY_INVALID",
          });
        }
        if (bot.dryRun) {
          const tierProblem = await dryRunTierStrategyProblem(userId, canonicalKey, symbol);
          if (tierProblem) return res.status(tierProblem.status).json(tierProblem.body);
        }
        try {
          if (!bot.dryRun) await assertStrategyAllowed(userId, canonicalKey);
        } catch (e) {
          return res.status(e.status).json(e.body);
        }
        data.strategyKey = canonicalKey;
        data.strategyGroup = [];
        data.capitalPerStrategy = 0;
      }

      // Validasi capital bila dikirim
      if (capital !== undefined) {
        const cap = Number(capital);
        if (!Number.isFinite(cap) || cap <= 0) {
          return res.status(400).json({ ok: false, statusCode: 400, message: "capital harus angka lebih dari 0" });
        }
        // Hard upper limit: $1,000,000 per bot to catch fat-finger inputs
        if (cap > 1_000_000) {
          return res.status(400).json({ ok: false, statusCode: 400, message: "capital melebihi batas maksimum $1,000,000" });
        }
        data.capital = cap;
      }

      if (bot.dryRun) {
        const group = data.strategyKey !== undefined
          ? []
          : (Array.isArray(data.strategyGroup) ? data.strategyGroup : (bot.strategyGroup || []));
        const strategyCount = Math.max(1, group.length);
        if (capital !== undefined) {
          const capitalPerStrategy = Number(capital);
          data.capitalPerStrategy = capitalPerStrategy;
          data.capital = Number((capitalPerStrategy * strategyCount).toFixed(2));
        } else if (data.strategyGroup !== undefined || data.strategyKey !== undefined) {
          const oldStrategyCount = Math.max(1, bot.strategyGroup?.length || 1);
          const storedPerStrategy = Number(bot.capitalPerStrategy);
          const capitalPerStrategy = Number.isFinite(storedPerStrategy) && storedPerStrategy > 0
            ? storedPerStrategy
            : Number(bot.capital || 500) / oldStrategyCount;
          data.capitalPerStrategy = capitalPerStrategy;
          data.capital = Number((capitalPerStrategy * strategyCount).toFixed(2));
        }
      } else if (data.strategyGroup?.length) {
        data.capitalPerStrategy = (data.capital ?? bot.capital) / data.strategyGroup.length;
      }

      // Validasi tpMode bila dikirim
      if (tpMode !== undefined) {
        if (tpMode !== "full" && tpMode !== "partial") {
          return res.status(400).json({ ok: false, statusCode: 400, message: "tpMode harus 'full' atau 'partial'" });
        }
        data.tpMode = tpMode;
      }

      if (grokConfirmEnabled !== undefined) {
        data.grokConfirmEnabled = grokConfirmEnabled === true || grokConfirmEnabled === "true";
      }
      if (grokConfirmTpAdjust !== undefined) {
        data.grokConfirmTpAdjust = grokConfirmTpAdjust !== false && grokConfirmTpAdjust !== "false";
      }
      if (grokConfirmTpBandPct !== undefined) {
        const band = Number(grokConfirmTpBandPct);
        if (!Number.isFinite(band) || band < 1 || band > 50) {
          return res.status(400).json({ ok: false, statusCode: 400, message: "grokConfirmTpBandPct harus 1–50" });
        }
        data.grokConfirmTpBandPct = band;
      }
      if (grokConfirmTpRejectAction !== undefined) {
        if (!["skip", "use_rules_tp"].includes(grokConfirmTpRejectAction)) {
          return res.status(400).json({ ok: false, statusCode: 400, message: "grokConfirmTpRejectAction harus 'skip' atau 'use_rules_tp'" });
        }
        data.grokConfirmTpRejectAction = grokConfirmTpRejectAction;
      }

      const updated = await prisma.bot.update({
        where: { userId_symbol: { userId, symbol } },
        data,
      });

      // Buang instance lama (stopped) → start berikutnya rebuild dgn config baru.
      if (removeBotInstance) removeBotInstance(userId, symbol);

      await AuthService.logAction(
        userId,
        "BOT_CONFIG_UPDATE",
        "bot",
        bot.id,
        req.ip,
        req.headers["user-agent"]
      );

      res.json({
        ok: true,
        message: "Konfigurasi bot diperbarui",
        symbol,
        strategyKey: updated.strategyKey,
        capital: updated.capital,
      });
    })
  );

  /**
   * DELETE /api/v1/bots/:symbol
   * Hapus bot (beserta log & sesi via cascade). Hanya saat bot STOPPED.
   * IDOR-safe (userId scoped).
   */
  router.delete(
    "/:symbol",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });
      if (!bot) {
        return res.status(404).json({ ok: false, statusCode: 404, message: "Bot not found" });
      }

      const liveInstance = getBot(userId, symbol);
      if (liveInstance && liveInstance.getState().running) {
        return res.status(409).json({
          ok: false,
          statusCode: 409,
          message: "Hentikan bot terlebih dahulu sebelum menghapusnya.",
          code: "BOT_RUNNING",
        });
      }

      // Hapus instance in-memory (jika ada, stopped) lalu row DB.
      // BotLog & sesi terhapus otomatis via onDelete: Cascade di schema.
      if (removeBotInstance) removeBotInstance(userId, symbol);

      await prisma.bot.delete({
        where: { userId_symbol: { userId, symbol } },
      });

      await AuthService.logAction(
        userId,
        "BOT_DELETE",
        "bot",
        bot.id,
        req.ip,
        req.headers["user-agent"]
      );

      res.json({ ok: true, message: `Bot ${symbol} dihapus`, symbol });
    })
  );

  /**
   * GET /api/v1/bots/:symbol/balance
   * Get balance for a bot
   */
  router.get(
    "/:symbol/balance",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      const instance = getBot(userId, symbol);

      if (bot.dryRun || !instance) {
        return res.json({
          ok: true,
          symbol,
          balance: bot.capital,
          dryRun: true,
          available: bot.capital,
          equity: bot.capital,
        });
      }

      try {
        const balance = await instance.client.getBalance(instance.config.marginCoin);
        res.json({
          ok: true,
          symbol,
          ...balance,
        });
      } catch (err) {
        res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "Failed to fetch balance",
          error: err.message,
        });
      }
    })
  );

  /**
   * GET /api/v1/bots/:symbol/position-conflicts
   * Get position conflicts (FIXED - should not always warn)
   */
  router.get(
    "/:symbol/position-conflicts",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      const instance = getBot(userId, symbol);
      if (!instance) {
        return res.json({
          ok: true,
          symbol,
          allowed: true,
          reason: "No conflicts detected",
          totalOpen: 0,
          maxTotal: 5,
          symbolPositions: 0,
          maxPerSymbol: 1,
        });
      }

      // Get actual conflicts from instance
      const conflicts = instance.getPositionConflicts?.() || {
        allowed: true,
        reason: "Position can be opened",
        totalOpen: 0,
        maxTotal: 5,
        symbolPositions: 0,
        maxPerSymbol: 1,
      };

      res.json({
        ok: true,
        symbol,
        ...conflicts,
      });
    })
  );

  /**
   * GET /api/v1/bots/:symbol/logs
   * Get bot logs
   */
  router.get(
    "/:symbol/logs",
    validateSymbolFormat,
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const limit = Math.min(parseInt(req.query.limit) || 100, 1000);

      const bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });

      if (!bot) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Bot not found",
        });
      }

      // Get logs from DB (pagination coming in PHASE 2)
      const rows = await prisma.botLog.findMany({
        where:   { botId: bot.id },
        orderBy: { createdAt: "desc" },
        take:    limit,
      });

      const logs = rows.reverse().map(row => ({
        time:   row.createdAt,
        level:  row.level,
        msg:    row.message,
        symbol,
      }));

      res.json({
        ok: true,
        symbol,
        count: logs.length,
        logs,
      });
    })
  );

  /**
   * GET /api/v1/bots/strategies/catalog
   * Canonical strategy registry for FE pickers/filters (engines + race components).
   * Legacy Gen1 aliases are listed under `aliases` only — never as selectable options.
   */
  router.get("/strategies/catalog", asyncHandler(async (_req, res) => {
    const { getStrategyCatalog } = require("../../../config/strategies");
    res.json({ ok: true, ...getStrategyCatalog() });
  }));

  /**
   * GET /api/v1/bots/strategies/available
   * List strategies filtered by user's tier.
   * Returns allowed strategies + locked list with required tier.
   */
  router.get("/strategies/available", asyncHandler(async (req, res) => {
    const { strategyRegistry } = require("../../../core/strategy-engine/index");
    const { listTiers, getTierConfig } = require("../../../core/risk-engine/tierConfig");
    const { isStrategyLiveReady, resolveExecutionStrategies } = require("../../users/services/entitlement");

    const { tier, allowed, locked } = await getStrategyEntitlements(req.userId);
    const { grokConfirmAvailable, grokConfirmIncluded } = await getGrokConfirmEntitlement(req.userId);

    // The UI offers single portfolio choices from the dry-run pool.
    const toStrategyInfo = (key) => {
      const s = strategyRegistry.get(key);
      const base = s
        ? { key, label: s.config.label, description: s.config.description, version: s.config.version }
        : { key, label: key, description: "" };
      return {
        ...base,
        status: isStrategyLiveReady(key) ? "active" : "dry_run_only",
      };
    };

    const cfg = getTierConfig(tier);
    const equalWeight = cfg?.capitalAllocation?.equal;
    // Account add-ons are not part of the tier's automatic execution pool.
    const liveStrategies = resolveExecutionStrategies(tier, "live");
    const count = liveStrategies.length;

    res.json({
      ok: true,
      tier,
      grokConfirmAvailable,
      grokConfirmIncluded,
      // Multi-Strategy per Coin: strategi yang akan jalan OTOMATIS (display-only).
      autoRun: count > 0,
      capitalAllocation: !count ? null : equalWeight ? `${(100 / count).toFixed(0)}% each` : "custom",
      maxPositionsPerSymbol: cfg?.maxPositionsPerSymbol ?? count,
      note: count ? "Automatic pools depend on mode and symbol."
        : "BTCUSDT portfolios support backtest and dry-run only. Live execution is unavailable.",
      strategies: allowed.map(toStrategyInfo),
      liveStrategies: liveStrategies.map(toStrategyInfo),
      dryRunStrategies: (await getTierStrategies(req.userId, "dry")).map(toStrategyInfo),
      locked: locked.map(({ key, requiredTier }) => ({
        ...toStrategyInfo(key),
        requiredTier,
      })),
      tiers: listTiers().map(({ key, label, price, strategies }) => ({
        key, label, price, strategies,
      })),
    });
  }));

  /**
   * GET /api/v1/bots/strategies/info/:strategyKey
   * Get strategy info
   */
  router.get("/strategies/info/:key", (req, res) => {
    const { key } = req.params;
    const { STRATEGIES } = require("#config/strategyDefaults.js");
    const canonical = ingressNormalizeStrategyKey(key);

    if (isRetiredStrategy(canonical)) {
      return res.status(404).json({
        ok: false,
        statusCode: 404,
        message: "Strategy not found",
      });
    }

    const strategyConfig = STRATEGIES[canonical];

    if (!strategyConfig) {
      return res.status(404).json({
        ok: false,
        statusCode: 404,
        message: "Strategy not found",
      });
    }

    const riskConfig = {
      riskPerTrade: strategyConfig.riskPerTrade || 0.01,
      maxDailyLossPct: strategyConfig.maxDailyLossPct || 0.05,
      maxTradesPerDay: strategyConfig.maxTradesPerDay || 10,
    };

    const response = {
      name: strategyConfig.name,
      label: strategyConfig.label,
      description: strategyConfig.description,
      interval: strategyConfig.interval,
      leverage: strategyConfig.leverage || 1,
      riskConfig,
    };

    if (canonical === "AF_BOS_DISPLACEMENT") {
      response.profileId = strategyConfig.profileId;
      response.canonicalKey = canonical;
      if (key.toUpperCase() === "ADAPTIVE_FUSION") response.migratedFrom = key;
    }

    res.json({
      ok: true,
      strategy: response,
    });
  });

  return router;
};
