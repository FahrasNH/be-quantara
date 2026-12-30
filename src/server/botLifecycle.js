// ─────────────────────────────────────────────────────────────────────────────
// botLifecycle.js — startup auto-resume, retry/anti-zombie handling and the
// bot↔DB watchdog. Extracted from server/app.js.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const notifier = require("#infra/notifications/TelegramNotifier.js");
const { pairClassifier } = require("#infra/classification/PairClassifier.js");
const { getTierStrategies, getUserTier } = require("#modules/users/services/entitlement.js");
const { getMaxConcurrentPositions } = require("#core/risk-engine/tierConfig.js");
const { mergeBotStartOverrides } = require("#modules/trading/services/botConfigMerge.js");
const { ingressNormalizeStrategyKey, isRetiredTrendKey, isTrendPortfolio, savedTrendOnly } = require("#config/strategyKeyNormalizer.js");
const {
  getBot,
  getCoordinator,
  createBotInstance,
  createMultiStrategyInstance,
} = require("./botRegistry");

// MULTI_STRATEGY_ENABLED: default ON; disable lewat env MULTI_STRATEGY_ENABLED=false.
const MULTI_STRATEGY_ENABLED = process.env.MULTI_STRATEGY_ENABLED !== "false";

// ── Startup Recovery: AUTO-RESUME running bots ─────────────────────────────
// Saat server restart (crash / deploy / OOM), semua BotEngine in-memory hilang.
// Sebelumnya bot yang sedang LIVE tidak pernah dipulihkan → user mengira masih
// jalan padahal mati, lalu start ulang dengan toggle FE yang default dry-run
// → bot "tiba-tiba pindah ke Dry Run".
//
// Fix: baca semua Bot yang running=true dari DB, lalu recreate + start ulang
// BotEngine-nya dengan dryRun & kredensial yang TERSIMPAN — jadi bot LIVE tetap
// LIVE tanpa intervensi user. start() akan me-reuse sesi terbuka (lihat
// openSession) sehingga tidak membuat sesi duplikat.

const RESUME_MAX_RETRIES = parseInt(process.env.RESUME_MAX_RETRIES, 10) || 3;
const _resumeInFlight = new Set(); // `${userId}::${symbol}` — cegah resume paralel ganda

/**
 * Resume satu bot dari record DB. Dipakai startup auto-resume & watchdog cron.
 * Gagal setelah N retry → set DB running=false + alert Telegram admin (anti-zombie).
 *
 * @returns {Promise<{ ok: boolean, action?: string, reason?: string }>}
 */
async function resumeOneBot(bot, { source = "startup" } = {}) {
  const inflightKey = `${bot.userId}::${bot.symbol}`;
  if (_resumeInFlight.has(inflightKey)) {
    return { ok: false, reason: "in-flight" };
  }
  _resumeInFlight.add(inflightKey);

  const prisma = require("../infrastructure/db/prismaClient");
  let lastErr = null;

  try {
    for (let attempt = 1; attempt <= RESUME_MAX_RETRIES; attempt++) {
      try {
        const result = await _resumeOneBotAttempt(bot, prisma);
        return result;
      } catch (e) {
        lastErr = e;
        console.warn(
          `[Resume/${source}] Percobaan ${attempt}/${RESUME_MAX_RETRIES} gagal ${bot.symbol}: ${e.message}`
        );
        if (attempt < RESUME_MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    }

    // Semua retry habis — tandai stopped di DB agar tidak zombie (running=true tanpa engine)
    try {
      await prisma.bot.update({
        where: { id: bot.id },
        data: { running: false, stoppedAt: new Date() },
      });
    } catch (dbErr) {
      console.error(`[Resume/${source}] Gagal set running=false ${bot.symbol}: ${dbErr.message}`);
    }

    const alertMsg =
      `[${source}] Gagal resume bot ${bot.symbol} (user ${bot.userId}) ` +
      `setelah ${RESUME_MAX_RETRIES} percobaan: ${lastErr?.message ?? "unknown"}. ` +
      `DB running=false (anti-zombie).`;
    console.error(`[Resume/${source}] ${alertMsg}`);
    notifier.notifyError(alertMsg);

    return { ok: false, reason: lastErr?.message ?? "max-retries" };
  } finally {
    _resumeInFlight.delete(inflightKey);
  }
}

/** Satu percobaan resume — throw bila gagal (untuk retry loop di resumeOneBot). */
async function _resumeOneBotAttempt(bot, prisma) {
  if (savedTrendOnly(bot)) {
    // Keep the original configuration and records. The user must choose a supported bot strategy.
    await prisma.bot.update({ where: { id: bot.id }, data: { running: false, stoppedAt: new Date() } });
    console.warn(`[Startup] ${bot.symbol}: strategi Trend Surge lama tidak dapat dilanjutkan otomatis.`);
    return { ok: true, action: "stopped-retired-strategy" };
  }
  const { getExchangeCredentials } = require("../modules/trading/services/userExchange");
  const { getConnectedExchange } = require("../modules/trading/services/ExchangeService");
  const { isAllowedSymbol } = require("../shared/constants/allowedSymbols");

  // Simbol di luar allowlist (delisted, mis. GRASSUSDT) resume dalam mode
  // monitor-only — TANPA flag ini bot ter-resume bisa buka posisi BARU pada
  // simbol delisted (jalur start manual sudah meneruskannya, resume belum).
  const legacyMonitorOnly = !isAllowedSymbol(bot.symbol);

  const connectedExchange = await getConnectedExchange(bot.userId);
  const creds = await getExchangeCredentials(bot.userId, connectedExchange || "bitget");
  const apiKey     = creds?.apiKey;
  const apiSecret  = creds?.apiSecret;
  const passphrase = creds?.apiPassphrase;

  // Bot LIVE tanpa kredensial tidak bisa dilanjutkan → tandai stopped.
  if (!bot.dryRun && (!apiKey || !apiSecret)) {
    await prisma.bot.update({ where: { id: bot.id }, data: { running: false, stoppedAt: new Date() } });
    console.warn(`[Startup] Bot LIVE ${bot.symbol} tidak punya API key → stopped`);
    return { ok: true, action: "stopped-no-creds" };
  }

  const exchangeType = (connectedExchange || "bitget").toLowerCase();
  if (!bot.dryRun && exchangeType === "okx" && !passphrase) {
    await prisma.bot.update({ where: { id: bot.id }, data: { running: false, stoppedAt: new Date() } });
    console.warn(`[Startup] Bot LIVE ${bot.symbol} OKX tanpa passphrase → stopped`);
    return { ok: true, action: "stopped-no-passphrase" };
  }

  let strategies = null;

  if (MULTI_STRATEGY_ENABLED) {
    const savedGroup = Array.isArray(bot.strategyGroup)
      ? bot.strategyGroup.filter(k => !isRetiredTrendKey(k) && !isTrendPortfolio(k))
      : [];
    try {
      const mode = bot.dryRun ? "dry" : "live";
      const tierStrategies = await getTierStrategies(bot.userId, mode);
      const dbStrategies = savedGroup;
      strategies = tierStrategies.length >= dbStrategies.length
        ? tierStrategies
        : dbStrategies;
      if (JSON.stringify(strategies) !== JSON.stringify(dbStrategies)) {
        await prisma.bot.update({
          where: { id: bot.id },
          data: { strategyGroup: strategies, strategyKey: strategies[0] },
        }).catch(() => {});
      }
    } catch (_) {
      strategies = savedGroup.length ? savedGroup : null;
    }
  }

  // Existing paper bots may have been created during the Grok-only policy.
  // Normalize them on resume back to the dry-run component observation pool.
  if (bot.dryRun) {
    const dryRunStrategies = await getTierStrategies(bot.userId, "dry").catch(() => []);
    if (dryRunStrategies.length > 0) strategies = dryRunStrategies;
    const needsMigration = JSON.stringify(bot.strategyGroup || []) !== JSON.stringify(strategies || [])
      || bot.strategyKey !== strategies?.[0];
    if (needsMigration && strategies?.length > 0) {
      await prisma.bot.update({
        where: { id: bot.id },
        data: { strategyGroup: strategies, strategyKey: strategies[0] },
      }).catch(() => {});
      bot.strategyKey = strategies[0];
      bot.strategyGroup = strategies;
    }
  }

  if (!bot.dryRun && Array.isArray(strategies) && strategies.length > 0) {
    const pc = pairClassifier.classify(bot.symbol);
    if (pc.tier === "VOLATILE") {
      const filtered = strategies.filter((s) => !pc.blockedStrategies.includes(s));
      const volStrategies = filtered.length > 0 ? filtered : ["MEAN_REVERSION"];
      if (JSON.stringify(volStrategies) !== JSON.stringify(strategies)) {
        strategies = volStrategies;
        await prisma.bot.update({
          where: { id: bot.id },
          data: { strategyGroup: strategies, strategyKey: strategies[0] },
        }).catch(() => {});
        console.log(`[Startup] ${bot.symbol} VOLATILE → resume hanya [${strategies.join(",")}] (filter MR-only)`);
      }
    }
  }

  const useMulti = MULTI_STRATEGY_ENABLED && strategies && strategies.length > 0;

  let accountOpenCap;
  try {
    accountOpenCap = getMaxConcurrentPositions(await getUserTier(bot.userId));
    getCoordinator(bot.userId).setMaxAccountOpenPositions(accountOpenCap);
  } catch (e) {
    accountOpenCap = getMaxConcurrentPositions(undefined);
    console.warn(`[Startup] Gagal resolve cap posisi tier ${bot.symbol}: ${e.message} — fallback ${accountOpenCap}`);
  }

  let instance;
  if (useMulti) {
    instance = await createMultiStrategyInstance(bot.userId, bot.symbol, {
      strategies,
      capital:     bot.capital,
      dryRun:      bot.dryRun,
      tpMode:      bot.tpMode ?? "full",
      botId:       bot.id,
      configOverrides: bot.configOverrides,
      exchangeType,
      apiKey, apiSecret, passphrase,
      maxAccountOpenPositions: accountOpenCap,
      legacyMonitorOnly,
      grokConfirmEnabled:        bot.grokConfirmEnabled ?? false,
      grokConfirmTpAdjust:       bot.grokConfirmTpAdjust ?? true,
      grokConfirmTpBandPct:      bot.grokConfirmTpBandPct ?? undefined,
      grokConfirmTpRejectAction: bot.grokConfirmTpRejectAction ?? undefined,
    });
    console.log(`[Startup] Resume bot ${bot.symbol} multi-strategy [${strategies.join(",")}] tpMode:${bot.tpMode ?? "full"} (${bot.dryRun ? "dry-run" : "LIVE"})${legacyMonitorOnly ? " [monitor-only]" : ""}`);
  } else {
    instance = createBotInstance(bot.userId, bot.symbol, mergeBotStartOverrides({
      dbConfigOverrides: bot.configOverrides,
      strategyKey: bot.strategyKey,
      explicit: {
        capital:     bot.capital,
        strategyKey: ingressNormalizeStrategyKey(bot.strategyKey, {
          source: "app.startup-resume",
          mode: "live",
        }),
        dryRun:      bot.dryRun,
        tpMode:      bot.tpMode ?? "full",
        botId:       bot.id,
        userId:      bot.userId,
        exchangeType,
        apiKey, apiSecret, passphrase,
        maxAccountOpenPositions: accountOpenCap,
        legacyMonitorOnly,
        grokConfirmEnabled:        bot.grokConfirmEnabled ?? false,
        grokConfirmTpAdjust:       bot.grokConfirmTpAdjust ?? true,
        grokConfirmTpBandPct:      bot.grokConfirmTpBandPct ?? undefined,
        grokConfirmTpRejectAction: bot.grokConfirmTpRejectAction ?? undefined,
      },
    }));
    console.log(`[Startup] Resume bot ${bot.symbol} single-strategy [${bot.strategyKey}] (${bot.dryRun ? "dry-run" : "LIVE"})${legacyMonitorOnly ? " [monitor-only]" : ""}`);
  }

  const fresh = await prisma.bot.findUnique({ where: { id: bot.id }, select: { running: true } });
  if (!fresh?.running) {
    console.log(`[Startup] Skip resume ${bot.symbol} — sudah di-stop selagi warm-up`);
    return { ok: true, action: "skipped-stopped-during-warmup" };
  }

  const liveState = instance.getState();
  if (!liveState.running && !liveState.starting) await instance.start();
  return { ok: true, action: "resumed" };
}

async function resumeRunningBots() {
  try {
    const prisma = require("../infrastructure/db/prismaClient");

    const bots = await prisma.bot.findMany({
      where: { running: true },
    });

    console.log(`[Startup] 🔁 Auto-resume: ${bots.length} bot dengan running=true ditemukan`);

    let resumed = 0;
    let stopped = 0;
    let failed = 0;

    const seenResumeKeys = new Set();
    const resumeQueue = bots.filter((b) => {
      const k = `${b.userId}::${b.symbol}`;
      if (seenResumeKeys.has(k)) {
        console.warn(`[Startup] Lewati duplikat resume ${b.symbol} (baris bot ganda untuk user ${b.userId})`);
        return false;
      }
      seenResumeKeys.add(k);
      return true;
    });

    for (const bot of resumeQueue) {
      const result = await resumeOneBot(bot, { source: "startup" });
      if (result.ok) {
        if (result.action === "resumed" || result.action === "skipped-stopped-during-warmup") resumed++;
        else if (String(result.action || "").startsWith("stopped")) stopped++;
      } else {
        failed++;
      }
      if (resumeQueue.indexOf(bot) < resumeQueue.length - 1) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }

    console.log(`[Startup] ✅ Auto-resume selesai: ${resumed} dilanjutkan, ${stopped} dihentikan, ${failed} gagal`);
  } catch (err) {
    console.warn("[Startup] resumeRunningBots error (non-fatal):", err.message);
  } finally {
    _resumeInFlight.clear();
  }
}

/**
 * Watchdog cron: deteksi bot zombie (DB running=true tapi tidak ada instance in-memory
 * dan sudah >2 menit sejak startedAt) lalu trigger resume. HealthChecker.js fokus pada
 * metrik sistem (CPU/mem); watchdog ini khusus konsistensi bot↔DB.
 */
async function runBotWatchdog() {
  try {
    const hc = getHealthChecker();
    if (hc && !hc.isHealthy()) {
      console.warn("[Watchdog] Skip tick — HealthChecker melaporkan sistem unhealthy");
      return;
    }

    const prisma = require("../infrastructure/db/prismaClient");
    const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000);

    const candidates = await prisma.bot.findMany({
      where: {
        running: true,
        startedAt: { lt: twoMinAgo },
      },
    });

    if (candidates.length === 0) return;

    for (const bot of candidates) {
      const instance = getBot(bot.userId, bot.symbol);
      if (instance) continue;

      console.warn(
        `[Watchdog] Zombie bot: ${bot.symbol} (user ${bot.userId}) — DB running=true, tidak ada engine, startedAt >2m → resume`
      );
      await resumeOneBot(bot, { source: "watchdog" });
    }
  } catch (err) {
    console.warn("[Watchdog] Error (non-fatal):", err.message);
  }
}

function startBotWatchdog() {
  const intervalMs = parseInt(process.env.BOT_WATCHDOG_INTERVAL_MS, 10) || 60_000;
  setInterval(() => runBotWatchdog(), intervalMs).unref?.();
  // Tunda tick pertama agar startup auto-resume selesai dulu
  setTimeout(() => runBotWatchdog(), Math.max(intervalMs, 90_000)).unref?.();
  console.log(`[Watchdog] Bot zombie checker aktif (interval ${intervalMs / 1000}s)`);
}

/** Lazy singleton HealthChecker (opsional) — skip watchdog bila sistem unhealthy. */
let _healthCheckerInstance = null;
function getHealthChecker() {
  if (_healthCheckerInstance !== null) return _healthCheckerInstance;
  try {
    const HealthChecker = require("../infrastructure/monitoring/HealthChecker");
    _healthCheckerInstance = new HealthChecker({ checkInterval: 60_000 });
  } catch {
    _healthCheckerInstance = false;
  }
  return _healthCheckerInstance || null;
}

module.exports = {
  resumeOneBot,
  resumeRunningBots,
  runBotWatchdog,
  startBotWatchdog,
  getHealthChecker,
};
