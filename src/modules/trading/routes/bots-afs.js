// Updated bots-afs.js to use passed-in helper functions and support userId filtering

module.exports = function createBotsRouter(helpers) {
  const { getBot, createBotInstance, createMultiStrategyInstance, removeBotInstance, sharedClient, getCoordinator, acquireStartLock } = helpers;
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
  const { getUserBotLogs, deleteUserBotLogs } = require("../../../infrastructure/db/botLogRepository");
  const { assertStrategyAllowed, getStrategyEntitlements, getTierStrategies, getUserTier, shouldAutoEnableGrokConfirm, getGrokConfirmEntitlement } = require("../../users/services/entitlement");
  // Cap account-wide posisi terbuka per-tier (fix meter "8/4").
  const { getMaxConcurrentPositions, getMaxActiveBots } = require("../../../core/risk-engine/tierConfig");
  const { ingressNormalizeStrategyKey, assertBotStrategySupported } = require("../../../config/strategyKeyNormalizer");
  const {
    DRY_RUN_NEWS_STRATEGY_KEY,
    DRY_RUN_COMPONENT_STRATEGIES,
    isDryRunMode,
  } = require("../../../config/dryRunNewsStrategy");
  const { mergeBotStartOverrides } = require("../services/botConfigMerge");
  const db = require("../../../infrastructure/db/database");

  // Feature flag: Auto Multi-Strategy Execution per Coin. Default ON untuk staging
  // dry-run (TASK 4.3), OFF di production via MULTI_STRATEGY_ENABLED=false.
  const MULTI_STRATEGY_ENABLED = process.env.MULTI_STRATEGY_ENABLED !== "false";

  // ── Patch middleware/domain (Quantara Patch v1.0) ──────────────────────────
  const { strategyGuard } = require("../../../shared/middleware/strategyGuard");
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
  const createBotRouteHelpers = require("./bots/botRouteHelpers");
  const {
    calcPositionUnrealizedPL,
    sumUnrealizedPnL,
    assertBotCap,
    fetchMarkPrice,
    enrichPositionsWithUnrealized,
    mergeBotWithLiveState,
  } = createBotRouteHelpers({ sharedClient, getBot });

  const startBotHandler = require("./bots/startBotHandler")({
    asyncHandler, prisma, getUserTier, getTierStrategies, assertStrategyAllowed, ingressNormalizeStrategyKey,
    MULTI_STRATEGY_ENABLED, getPairTierMetrics, sharedClient, pairClassifier, ALLOWED_SYMBOLS, isAllowedSymbol,
    assertBotCap, shouldAutoEnableGrokConfirm, getCoordinator, _acquireStartLock, createBotInstance,
    createMultiStrategyInstance, mergeBotStartOverrides, AuthService, db, emergencyStopConfirmGuard,
    issueConfirmToken, DEFAULT_MAX_AGE_MS, calcPositionUnrealizedPL, sumUnrealizedPnL, fetchMarkPrice,
    enrichPositionsWithUnrealized, getBot, isDryRunMode, DRY_RUN_NEWS_STRATEGY_KEY, DRY_RUN_COMPONENT_STRATEGIES,
  });
  const patchBotHandler = require("./bots/patchBotHandler")({
    asyncHandler, prisma, assertStrategyAllowed, ingressNormalizeStrategyKey, getUserTier, getMaxConcurrentPositions,
    getStrategyEntitlements, AuthService, db, isDryRunMode, DRY_RUN_NEWS_STRATEGY_KEY, DRY_RUN_COMPONENT_STRATEGIES,
    removeBotInstance, MULTI_STRATEGY_ENABLED, shouldAutoEnableGrokConfirm,
  });

  /**
   * GET /api/v1/bots
   * List all bots for current user
   */
  router.get(
    "/",
    asyncHandler(async (req, res) => {
      const userId = req.userId;

      const bots = await prisma.bot.findMany({
        where: { userId },
        select: {
          id: true,
          symbol: true,
          capital: true,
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
      const logs  = await getUserBotLogs(req.userId, limit);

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
   *   committed: { BTCUSDT: 0, ETHUSDT: 0, SOLUSDT: 0 },
   *   remaining: 46.63,
   *   minimumForLeverage2x: { BTCUSDT: 47.47, ETHUSDT: 23.50, SOLUSDT: 4.73 }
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
      try {
        const tier = await getUserTier(userId);
        maxConcurrentPositions = getMaxConcurrentPositions(tier);
        maxActiveBots = getMaxActiveBots(tier);
        botCount = await prisma.bot.count({ where: { userId } });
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
        ETHUSDT: 23.50,  // ~0.01 ETH × $2,350 / 2x
        SOLUSDT: 4.73,   // ~0.1 SOL × $94.60 / 2x
        BNBUSDT: 11.75,  // ~0.05 BNB × $470 / 2x
        XRPUSDT: 5.00,   // ~10 XRP × $1.00 / 2x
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
        strategies = await getTierStrategies(userId, mode);
        if (!strategies.length) {
          return res.status(400).json({
            ok: false,
            message: `Tier kamu belum punya strategi yang siap untuk mode ${mode}.`,
          });
        }
      } else {
        const strategyKey = ingressNormalizeStrategyKey(
          explicitStrategyKey || "SMART_MONEY_CONCEPTS",
          { source: "bots-afs.create", mode: isLive ? "live" : "dry" },
        );
        try {
          assertBotStrategySupported(strategyKey);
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

      const botData = {
        strategyKey:        strategies[0],
        strategyGroup:      useMulti ? strategies : [],
        capitalPerStrategy: useMulti ? cap / strategies.length : 0,
        capital:            cap,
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
    startBotHandler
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
      try {
        await assertStrategyAllowed(userId, canonicalKey);
      } catch (e) {
        return res.status(e.status).json(e.body);
      }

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
      const updated = await prisma.bot.update({
        where: { userId_symbol: { userId, symbol } },
        data: { strategyKey: canonicalKey },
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
    strategyGuard, // memblok BREAKOUT_RETEST bila strategyKey dikirim
    patchBotHandler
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
    const { isStrategyLiveReady } = require("../../users/services/entitlement");

    const { tier, allowed, locked } = await getStrategyEntitlements(req.userId);
    const { grokConfirmAvailable, grokConfirmIncluded } = await getGrokConfirmEntitlement(req.userId);

    // TASK 3.2: tandai status tiap strategi. Pada flow Multi-Strategy per Coin,
    // SEMUA strategi tier berjalan otomatis — ini hanya untuk display (bukan pilihan).
    const toStrategyInfo = (key) => {
      const s = strategyRegistry.get(key);
      const base = s
        ? { key, label: s.config.label, description: s.config.description, version: s.config.version }
        : { key, label: key, description: "" };
      return {
        ...base,
        status: s?.config.backtestOnly ? "backtest_only" : isStrategyLiveReady(key) ? "active" : "dry_run_only",
      };
    };

    const cfg = getTierConfig(tier);
    const equalWeight = cfg?.capitalAllocation?.equal;
    const count = allowed.filter(k => !strategyRegistry.get(k)?.config.backtestOnly).length || 1;

    res.json({
      ok: true,
      tier,
      grokConfirmAvailable,
      grokConfirmIncluded,
      // Multi-Strategy per Coin: strategi yang akan jalan OTOMATIS (display-only).
      autoRun: true,
      capitalAllocation: equalWeight ? `${(100 / count).toFixed(0)}% each` : "custom",
      maxPositionsPerSymbol: cfg?.maxPositionsPerSymbol ?? count,
      note: "Eligible bot strategies run automatically. Trend Surge is available in Backtest.",
      strategies: allowed.map(toStrategyInfo),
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

    const strategyConfig = STRATEGIES[key];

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

    // Race-pool components for AF (Gen2). Legacy A/B/C PDF presets are unrelated.
    const { normalizeStrategyKey, TIER_COMPONENT_MAP } = require("../../../config/strategies");
    const canonical = normalizeStrategyKey(key);
    if (canonical === "SMART_MONEY_CONCEPTS" || key === "ADAPTIVE_FUSION") {
      response.components = (TIER_COMPONENT_MAP.FOUNDRY?.active || []).map((ck) => ({
        key: ck,
        name: STRATEGIES[ck]?.label || ck,
      }));
      response.canonicalKey = "SMART_MONEY_CONCEPTS";
      if (key !== "SMART_MONEY_CONCEPTS") response.deprecatedAliasOf = "SMART_MONEY_CONCEPTS";
    }

    res.json({
      ok: true,
      strategy: response,
    });
  });

  return router;
};
