// ─── src/server/app.js (Refactored with Auth & Validation) ─────────────────
// Quantara API Server — Multi-Bot with Auth Layer

const express = require("express");
const cors = require("cors");
const compression = require("compression");
const helmet = require("helmet");
const http = require("http");
const rateLimit = require("express-rate-limit");

const cfg = require("../config/env");
const { createExchangeClient } = require("../infrastructure/exchange");
const backup = require("../infrastructure/backup/BackupScheduler");
const telegramBot = require("../infrastructure/notifications/TelegramBotPoller");

// Middleware
const { authMiddleware } = require("../shared/middleware/auth");
const { errorHandler } = require("../shared/middleware/errorHandler");

// Routes
const createAuthRouter = require("../modules/auth/routes/auth");
const createBotsRouter = require("../modules/trading/routes/bots-afs");
const createMarketRouter = require("../modules/market/routes/market");
const createHistoryRouter = require("../modules/trading/routes/history");
const createBacktestRouter = require("../modules/backtest/routes/backtest");
const createAiRouter = require("../modules/research/routes/ai");
const createLegacyRouter = require("../modules/trading/routes/legacy");
const createAccountRouter = require("../modules/trading/routes/account");
const createAdminRouter = require("../modules/admin/routes/admin");
const createSubscriptionRouter = require("../modules/payment/routes/subscription");
const createAdminVouchersRouter = require("../modules/payment/routes/adminVouchers");
const { createPaymentsRouter, createPaymentWebhookRouter } = require("../modules/payment/routes/payments");
const createAnalyticsRouter    = require("../modules/analytics/routes/analytics");
const createMetaSelectorRouter = require("../modules/ml/routes/metaSelector");
const createResearchDatasetRouter = require("../modules/research/routes/researchDataset");
const createParametersRouter   = require("../modules/ml/routes/parameters");

// ── Env validation (fail-fast sebelum boot) ─────────────────────────────────
cfg.validate();

const { isEmailConfigured, verifySmtpConnection } = require("../modules/auth/services/EmailService");
if (!isEmailConfigured()) {
  console.warn(
    "[startup] EMAIL_* belum dikonfigurasi — email verifikasi & reset password tidak akan terkirim."
  );
} else if (cfg.APP_URL === "http://localhost:5173") {
  console.warn(
    "[startup] APP_URL masih default localhost — link di email verifikasi/reset akan salah. Set APP_URL ke domain frontend."
  );
} else {
  verifySmtpConnection().catch(() => {});
}

// ── Feature flags / shared deps ───────────────────────────────────────────
const { pairClassifier } = require("#infra/classification/PairClassifier.js");
const db = require("#infra/db/database.js");

// ── CORS & Security ────────────────────────────────────────────────────────
// Domain produksi dibaca dari env (cfg.corsOrigins). Localhost ditangani terpisah.
const ALLOWED_ORIGINS = cfg.corsOrigins;

// Izinkan semua localhost port tanpa batasan NODE_ENV.
// Localhost tidak dapat diakses dari luar mesin → aman secara default.
// Vite auto-geser port (5173→5174→5175 dst) sehingga kita izinkan semua.
function isOriginAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  // APP_URL = canonical FE domain (dev/staging/prod). Guard against mis-set CORS_ORIGINS
  // on VPS — common cause of "CORS not allowed" on https://dev.quantara.software login.
  if (cfg.APP_URL) {
    try {
      if (origin === new URL(cfg.APP_URL).origin) return true;
    } catch { /* ignore malformed APP_URL */ }
  }
  // Localhost selalu diizinkan (development & production — tidak ada risiko keamanan)
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  // Staging/dev VPS: Vite `npm run dev -- --host 0.0.0.0` → Origin http://<vps-ip>:5173
  // (bukan localhost). APP_ENV=staging|development di PM2; prod tetap strict.
  const appEnv = process.env.APP_ENV || "";
  if (appEnv === "staging" || appEnv === "development") {
    if (/^https?:\/\/(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(origin)) return true;
  }
  return false;
}

const app = express();

// ── Trust proxy (CRITICAL untuk rate limiting di belakang nginx) ────────────
// Tanpa ini, express-rate-limit memakai IP socket (= IP nginx), sehingga SEMUA
// user berbagi satu bucket rate-limit. Set ke jumlah hop proxy (1 = satu nginx).
// req.ip akan membaca X-Forwarded-For dari nginx → rate limit per-user yang benar.
app.set("trust proxy", parseInt(process.env.TRUST_PROXY_HOPS) || 1);

// Security
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({
  origin: (origin, cb) => {
    if (isOriginAllowed(origin)) {
      cb(null, true);
    } else {
      cb(new Error("CORS not allowed"));
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
}));

// Body parsing
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));

// Rate limiting
// AUTH_RATE_LIMIT bisa di-set via .env untuk melonggarkan limit saat testing
const AUTH_MAX = parseInt(process.env.AUTH_RATE_LIMIT) || (process.env.NODE_ENV === "production" ? 10 : 100);

// API_RATE_LIMIT: limit per-IP untuk SEMUA endpoint /api/v1 (kecuali auth).
// Dashboard real-time melakukan banyak polling sah (ticker, bot status, balance),
// jadi 100/15min terlalu kecil → 429. Default 1000/15min memberi headroom cukup
// untuk satu user dengan beberapa tab, sambil tetap mencegah abuse.
// Per-IP karena trust proxy sudah aktif (lihat app.set di atas).
const API_MAX = parseInt(process.env.API_RATE_LIMIT) || 1000;

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: API_MAX,
  standardHeaders: true,  // kirim RateLimit-* headers agar FE bisa baca sisa kuota
  legacyHeaders: false,
  message: { ok: false, statusCode: 429, message: "Terlalu banyak percobaan. Tunggu sekitar 15 menit sebelum mencoba lagi." },
  skip: (req) => {
    if (process.env.NODE_ENV !== "production") return true;
    // Exempt backtest polling — called every few seconds during long-running jobs
    if (req.method === "GET" && (
      req.path.startsWith("/backtest/job-status/")
      || req.path.startsWith("/backtest/job-result/")
    )) return true;
    return false;
  },
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: AUTH_MAX,
  message: { ok: false, statusCode: 429, message: "Terlalu banyak percobaan. Tunggu sekitar 15 menit sebelum mencoba lagi." },
  skip: (req) => {
    // Rate limiting only in production
    if (process.env.NODE_ENV !== "production") return true;
    // Skip refresh - has its own refreshLimiter (20/15min)
    if (req.method === "POST" && req.path === "/refresh") {
      return true;
    }
    // Only limit POST requests
    return req.method !== "POST";
  },
});

app.use("/api/v1/auth/", authLimiter);
app.use("/api/v1/", limiter);

// ── Shared Exchange Client (singleton untuk market data) ───────────────────
const sharedClient = createExchangeClient();

// ── Bot Management (in-memory) → ./botRegistry ─────────────────────────────
const {
  botsMap,
  getCoordinator,
  acquireStartLock,
  getBot,
  getAllBots,
  removeBotInstance,
  stopAllUserBotsInMemory,
  stopAllBotsInMemory,
  createBotInstance,
  createMultiStrategyInstance,
} = require("./botRegistry");

// ── Routes ────────────────────────────────────────────────────────────────

// Health check (public) → ./health
const { healthHandler, checkPm2RestartHealth } = require("./health");

// Root health (direct backend access)
app.get("/health", healthHandler);

// Versioned health (public — reachable through nginx /api/ proxy)
app.get("/api/v1/health", healthHandler);

// Auth routes (public — NO authentication required)
app.use("/api/v1/auth", createAuthRouter());

// ✅ FIX: Apply auth middleware ONLY to protected routes
// Bots routes (protected, user-isolated)
app.use("/api/v1/bots", authMiddleware, createBotsRouter({ getBot, getAllBots, createBotInstance, createMultiStrategyInstance, removeBotInstance, sharedClient, getCoordinator, acquireStartLock }));

// Market routes (protected)
app.use("/api/v1/market", authMiddleware, createMarketRouter({
  sharedClient,
  bots: { values: () => Object.values(botsMap), entries: () => Object.entries(botsMap) },
  getBot,
  SYMBOLS_LIST: cfg.symbolsList,
}));

// History routes (protected)
app.use("/api/v1/history", authMiddleware, createHistoryRouter({ SYMBOLS_LIST: cfg.symbolsList, getAllBots }));

// Backtest routes (protected)
app.use("/api/v1/backtest", authMiddleware, createBacktestRouter({ SYMBOLS_LIST: cfg.symbolsList }));

// AI training & optimizer (xAI Grok — console.x.ai)
app.use("/api/v1/ai", authMiddleware, createAiRouter());

// Legacy routes (protected - deprecated)
app.use("/api/v1/legacy", authMiddleware, createLegacyRouter({ getBot, SYMBOLS_LIST: cfg.symbolsList }));

// Account routes (protected)
app.use("/api/v1/account", authMiddleware, createAccountRouter({ stopAllUserBotsInMemory }));
app.use("/api/v1/subscription", authMiddleware, createSubscriptionRouter());

// Payment & Voucher System (Sprint 5). Webhook is PUBLIC (SHA512-signature auth)
// and MUST be mounted before the authed /payments router so authMiddleware never
// gates it. Admin voucher CRUD self-guards (JWT + admin role) inside its router.
app.use("/api/v1/payments/webhook", createPaymentWebhookRouter());
app.use("/api/v1/payments", authMiddleware, createPaymentsRouter());
app.use("/api/v1/admin/vouchers", createAdminVouchersRouter());

app.use("/api/v1/admin",   createAdminRouter({ stopAllBotsInMemory, getBot })); // routes self-guard (JWT+role); ADMIN_SECRET only for the legacy billing stub

// Sprint 2 / PA-3 — Internal Analytics API (authMiddleware already ran)
app.use("/api/v1/internal/analytics", authMiddleware, createAnalyticsRouter());

// Sprint 3 / MS-3 — MetaSelector API (wss injected lazily after server creation)
// Route uses a lazy wss reference so advisory WS events work correctly.
const _metaSelectorWssRef = { current: null };
app.use("/api/v1/internal/meta-selector", authMiddleware, createMetaSelectorRouter(_metaSelectorWssRef));
app.use("/api/v1/internal/research-dataset", authMiddleware, createResearchDatasetRouter());
app.use("/api/v1/internal/parameters",   authMiddleware, createParametersRouter());

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    ok: false,
    statusCode: 404,
    message: "Endpoint not found",
  });
});

// Error handling (last middleware)
app.use(errorHandler);

// ── HTTP Server + WebSocket hub ────────────────────────────────────────────
const server = http.createServer(app);
const { wss } = require("./wsHub").createWsHub({ server, getAllBots });

// Wire wss into MetaSelector lazy ref (Sprint 3 / MS-3)
_metaSelectorWssRef.current = wss;

// ── Server Start ───────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

// ── Startup recovery + watchdog → ./botLifecycle ───────────────────────────
const { startBotWatchdog, resumeRunningBots } = require("./botLifecycle");

// Pastikan tabel engine (Postgres) siap sebelum menerima request.
const { assertMlGateProductionSafety } = require("../modules/ml/guards/mlGateProductionGuard");

db.init()
  .then(() => {
    assertMlGateProductionSafety();
    server.listen(PORT, () => {
      console.log(`\n🚀 Quantara Bot Server running on ${PORT}`);
      console.log(`📊 Dashboard: http://localhost:5173`);
      console.log(`🔐 Auth enabled`);
      console.log(`📡 WebSocket: ws://localhost:${PORT}/ws\n`);
    });
    // Backup otomatis tiap 24 jam — berjalan di dalam proses Node.js, tanpa cron
    backup.start();
    telegramBot.start();
    // Weekly/daily StrategyPerformance aggregation + WalkForwardJob (Sunday 23:00 UTC)
    const performanceAggregationCron = require("../infrastructure/cron/performanceAggregationCron");
    performanceAggregationCron.start();
    // Purge soft-deleted exchange keys older than 7 days (every 6h)
    const { scheduleKeyPurge } = require("../modules/trading/services/exchangeKeyPurge");
    scheduleKeyPurge();

    pairClassifier.refreshDynamic().catch(() => {});
    setInterval(() => pairClassifier.refreshDynamic().catch(() => {}), 2 * 60 * 60 * 1000);

    // snapshot terakhir (sinyal ambang 0.48/0.65/0.78 mulai usang → jalankan
    // scripts/recalibrate-pair-tiers.js). Observasi saja, tidak mengubah ambang.
    const { pairTierDriftMonitor } = require("../infrastructure/classification/PairTierDriftMonitor");
    pairTierDriftMonitor.start();
    checkPm2RestartHealth();
    startBotWatchdog();
    // Pulihkan bot yang sedang berjalan (async, tidak memblok startup)
    resumeRunningBots();
  })
  .catch((err) => {
    console.error("[STARTUP] Gagal inisialisasi database:", err.message);
    // eslint-disable-next-line no-process-exit -- failed bootstrap must terminate the process
    process.exit(1);
  });

// Graceful shutdown
process.on("SIGTERM", async () => {
  console.log("[SHUTDOWN] SIGTERM received, shutting down gracefully...");
  telegramBot.stop();
  backup.stop();
  try {
    require("../infrastructure/cron/performanceAggregationCron").stop();
  } catch { /* optional */ }
  server.close(async () => {
    await db.close();
    // eslint-disable-next-line no-process-exit -- graceful SIGTERM shutdown
    process.exit(0);
  });
});

module.exports = { app, server, wss };
