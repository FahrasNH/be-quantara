const { asyncHandler } = require("../../../shared/middleware/errorHandler");
const BitgetClient = require("../../../infrastructure/exchange/BitgetClient");
const BinanceClient = require("../../../infrastructure/exchange/BinanceClient");
const OkxClient = require("../../../infrastructure/exchange/OkxClient");
const {
  listExchangesMasked,
  getExchangeCredentials,
  upsertExchange,
  deleteExchange,
} = require("../services/userExchange");
const cfg = require("../../../config/env");
const { deleteUserBotLogs } = require("../../../infrastructure/db/botLogRepository");
const ExchangeService = require("../services/ExchangeService");
const { getMarginPolicy } = require("../../../config/marginPolicy");

// PrismaClient bersama (satu instance untuk seluruh proses) — lihat prismaClient.js
const prisma = require("../../../infrastructure/db/prismaClient");

// Cache balance per-user untuk hindari rate-limit Bitget (TTL 60s)
const balanceCache = new Map(); // userId -> { ts, data }
const BALANCE_TTL = 60_000;

/** Ambil saldo settlement dari exchange yang terhubung. */
async function fetchLiveExchangeBalance(exchangeType, creds) {
  const type = (exchangeType || "bitget").toLowerCase();
  if (type === "bitget") {
    const client = new BitgetClient(creds.apiKey, creds.apiSecret, creds.apiPassphrase);
    return client.getBalance("BTC");
  }
  if (type === "binance") {
    const client = new BinanceClient(creds.apiKey, creds.apiSecret);
    return client.getBalance("USDT");
  }
  if (type === "okx") {
    const client = new OkxClient(creds.apiKey, creds.apiSecret, creds.apiPassphrase || "");
    return client.getBalance("USDT");
  }
  throw new Error(`Exchange "${type}" tidak didukung untuk balance`);
}

module.exports = function createAccountRouter(helpers = {}) {
  const { stopAllUserBotsInMemory } = helpers;
  const express = require("express");
  const router = express.Router();

  router.get(
    "/balance",
    asyncHandler(async (req, res) => {
      const userId = req.userId;

      const bots = await prisma.bot.findMany({
        where: { userId },
        select: { capital: true, dryRun: true, running: true },
      });

      let totalBalance = 0;
      for (const bot of bots) {
        totalBalance += bot.capital || 0;
      }

      res.json({
        ok: true,
        balance: totalBalance,
        currency: "USDT",
        activeBots: bots.filter((b) => b.running).length,
        totalBots: bots.length,
      });
    })
  );

  router.get(
    "/exchange-balance",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const exchangeType = (
        req.query.exchangeType ||
        (await ExchangeService.getConnectedExchange(userId)) ||
        "bitget"
      ).toLowerCase();
      const marginPolicy = getMarginPolicy(exchangeType);

      const cached = balanceCache.get(`${userId}:${exchangeType}`);
      if (cached && Date.now() - cached.ts < BALANCE_TTL) {
        return res.json(cached.data);
      }

      const creds = await getExchangeCredentials(userId, exchangeType);

      const notConnected = {
        ok: false,
        configured: false,
        message: "Exchange belum terhubung",
        currency: marginPolicy.marginUnit || "USDT",
        available: 0,
        equity: 0,
        unrealizedPL: 0,
        marginPolicy,
      };

      if (!creds?.apiKey || !creds?.apiSecret) {
        return res.json(notConnected);
      }

      try {
        const balance = await fetchLiveExchangeBalance(exchangeType, creds);
        const data = {
          ok: true,
          configured: true,
          exchangeType,
          currency: balance.marginUnit || marginPolicy.marginUnit || "USDT",
          available: balance.available || 0,
          equity: balance.equity || 0,
          unrealizedPL: balance.unrealizedPL || 0,
          marginCoin: balance.marginCoin || marginPolicy.settlementCoin,
          collateralCoin: balance.collateralCoin || marginPolicy.collateralCoin,
          collateralType: balance.collateralType || marginPolicy.collateralType,
          adjustedEquity: balance.adjustedEquity ?? balance.equity ?? 0,
          btcEquity: balance.btcEquity ?? 0,
          equityUsd: balance.equityUsd ?? null,
          availableUsd: balance.availableUsd ?? null,
          marginModel: balance.marginModel || marginPolicy.marginModel,
          quantityUnit: balance.quantityUnit || marginPolicy.quantityUnit,
          marginPolicy,
        };
        balanceCache.set(`${userId}:${exchangeType}`, { ts: Date.now(), data });
        res.json(data);
      } catch (err) {
        // Return 200 ok:false so FE can read and display the message instead of throwing.
        res.json({
          ok: false,
          configured: true,
          exchangeType,
          message: "Gagal mengambil balance dari exchange. Periksa API key dan passphrase Anda.",
          error: err.message,
          currency: marginPolicy.marginUnit || "USDT",
          available: 0,
          equity: 0,
          unrealizedPL: 0,
          marginPolicy,
        });
      }
    })
  );

  router.get(
    "/paper-balance",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const marginPolicy = getMarginPolicy("bitget");
      const capitalInput = parseFloat(process.env.DRY_RUN_VIRTUAL_BALANCE) || 1000;
      const referencePrice = marginPolicy.marginModel === "coin_m"
        ? Number(process.env.BITGET_COIN_M_REFERENCE_PRICE) || 100_000
        : null;
      const startingBalance = marginPolicy.marginModel === "coin_m"
        ? capitalInput / referencePrice
        : capitalInput;

      const trades = await prisma.trade.findMany({
        where: { bot: { userId, dryRun: true } },
        select: { pnl: true, status: true },
      });

      let realizedPnL = 0;
      let unrealizedPnL = 0;
      for (const t of trades) {
        if (t.status === "CLOSED") realizedPnL += t.pnl || 0;
        else unrealizedPnL += t.pnl || 0;
      }

      const equity = startingBalance + realizedPnL + unrealizedPnL;

      res.json({
        ok: true,
        configured: true,
        paper: true,
        currency: marginPolicy.marginUnit,
        marginModel: marginPolicy.marginModel,
        marginUnit: marginPolicy.marginUnit,
        pnlCurrency: marginPolicy.pnlCurrency,
        quantityUnit: marginPolicy.quantityUnit,
        capitalInput,
        capitalInputCurrency: marginPolicy.marginModel === "coin_m" ? "USD" : marginPolicy.marginUnit,
        referencePrice,
        startingBalance,
        realizedPnL,
        unrealizedPL: unrealizedPnL,
        available: startingBalance + realizedPnL,
        equity,
      });
    })
  );

  router.get(
    "/keys",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const exchanges = await listExchangesMasked(userId);

      res.json({
        ok: true,
        exchanges,
        configured: exchanges.length > 0,
        // backward compat — exchange pertama
        exchangeType: exchanges[0]?.exchangeType || "bitget",
        apiKey: exchanges[0]?.apiKey || null,
        apiSecret: exchanges[0]?.apiSecret || null,
        apiPassphrase: exchanges[0]?.apiPassphrase || null,
      });
    })
  );

  router.post(
    "/keys",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const exchangeType = (req.body.exchangeType || "bitget").toLowerCase();
      const { apiKey, apiSecret, apiPassphrase } = req.body;

      // Validate exchange against allowed list
      const allowedExchanges = cfg.allowedExchanges;
      if (allowedExchanges && !allowedExchanges.includes(exchangeType)) {
        return res.status(403).json({
          ok: false,
          statusCode: 403,
          message: `Exchange "${exchangeType}" tidak didukung. Hanya ${allowedExchanges.join(", ")} yang tersedia saat ini.`,
        });
      }

      // ── OKX API key validation ───────────────────────────────────────────
      if (exchangeType === "okx") {
        try {
          await ExchangeService.validateExchangeKey("okx", {
            apiKey,
            apiSecret,
            apiPassphrase,
          });
          await prisma.auditLog.create({
            data: {
              userId,
              action: "EXCHANGE_KEY_VALIDATED",
              resource: "UserExchange",
              details: JSON.stringify({ exchange: "okx", result: "passed" }),
              ipAddress: req.ip ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            },
          }).catch(() => {});
        } catch (err) {
          await prisma.auditLog.create({
            data: {
              userId,
              action: "EXCHANGE_KEY_REJECTED",
              resource: "UserExchange",
              details: JSON.stringify({
                exchange: "okx",
                code: err.code,
                reason: err.message,
                originalMessage: err.originalMessage || null,
              }),
              ipAddress: req.ip ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            },
          }).catch(() => {});
          return res.status(err.statusCode || 400).json({
            ok: false,
            statusCode: err.statusCode || 400,
            code: err.code || "OKX_VALIDATION_FAILED",
            message: err.message,
            detail: err.originalMessage || undefined,
          });
        }
      }

      // ── Task C: Binance API key permission validation ────────────────────
      // Reject keys with withdrawal permission or without futures permission.
      // Validation runs BEFORE storage — a failing key is never persisted (AC-3).
      // Outcome is written to the audit log either way (AC-4).
      if (exchangeType === "binance") {
        const ExchangeService = require("../services/ExchangeService");
        try {
          const detail = await ExchangeService.validateExchangeKey("binance", {
            apiKey,
            apiSecret,
          });
          await prisma.auditLog.create({
            data: {
              userId,
              action: "EXCHANGE_KEY_VALIDATED",
              resource: "UserExchange",
              details: JSON.stringify({ exchange: "binance", result: "passed", ...detail.detail }),
              ipAddress: req.ip ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            },
          });
        } catch (err) {
          await prisma.auditLog.create({
            data: {
              userId,
              action: "EXCHANGE_KEY_REJECTED",
              resource: "UserExchange",
              // Simpan penyebab ASLI dari exchange (originalMessage), bukan hanya
              // pesan yang sudah digeneralisasi — tanpa ini jejak forensiknya hilang
              // dan insiden berikutnya harus didiagnosis dari nol.
              details: JSON.stringify({
                exchange: "binance",
                code: err.code,
                reason: err.message,
                originalMessage: err.originalMessage || null,
              }),
              ipAddress: req.ip ?? null,
              userAgent: req.headers["user-agent"] ?? null,
            },
          }).catch(() => {});
          return res.status(err.statusCode || 400).json({
            ok: false,
            statusCode: err.statusCode || 400,
            code: err.code || "BINANCE_VALIDATION_FAILED",
            message: err.message,
            detail: err.originalMessage || undefined,
          });
        }
      }

      try {
        const result = await upsertExchange(userId, {
          apiKey,
          apiSecret,
          apiPassphrase,
          exchangeType,
        });

        balanceCache.delete(`${userId}:${exchangeType}`);
        ExchangeService._clearCaches();

        res.json({
          ok: true,
          message: `${exchangeType.charAt(0).toUpperCase() + exchangeType.slice(1)} API keys saved`,
          exchangeType: result.exchangeType,
          configured: true,
        });
      } catch (err) {
        res.status(err.statusCode || 500).json({
          ok: false,
          statusCode: err.statusCode || 500,
          message: err.message,
        });
      }
    })
  );

  router.delete(
    "/keys",
    asyncHandler(async (req, res) => {
      const userId = req.userId;
      const exchangeType = req.query.exchangeType || req.body?.exchangeType;

      if (!exchangeType) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "exchangeType is required",
        });
      }

      try {
        await deleteExchange(userId, exchangeType);
        balanceCache.delete(`${userId}:${exchangeType}`);
        ExchangeService._clearCaches();

        res.json({
          ok: true,
          message: `${exchangeType} disconnected`,
        });
      } catch (err) {
        res.status(err.statusCode || 500).json({
          ok: false,
          statusCode: err.statusCode || 500,
          message: err.message,
        });
      }
    })
  );

  // BE-DEBT-01: Account-level strategy preset — unused by FE (prefer per-bot
  // PATCH /bots/:symbol/config). Kept for backwards compatibility; Deprecation
  // headers advertise successor. Candidate for removal after traffic check.
  router.get(
    "/strategy",
    asyncHandler(async (req, res) => {
      res.setHeader("Deprecation", "true");
      res.setHeader("Link", '</api/v1/bots/:symbol/config>; rel="successor-version"');
      const userId = req.userId;

      const strategy = await prisma.userStrategy.findUnique({
        where: { userId },
      });

      if (!strategy) {
        return res.status(404).json({
          ok: false,
          statusCode: 404,
          message: "Strategy not configured",
        });
      }

      res.json({ ok: true, strategy, deprecated: true });
    })
  );

  router.post(
    "/strategy",
    asyncHandler(async (req, res) => {
      res.setHeader("Deprecation", "true");
      res.setHeader("Link", '</api/v1/bots/:symbol/config>; rel="successor-version"');
      const userId = req.userId;
      const { strategyKey, riskPerTrade, maxOpenPositions, leverage } = req.body;

      if (!strategyKey) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "strategyKey required",
        });
      }

      const strategy = await prisma.userStrategy.update({
        where: { userId },
        data: {
          strategyKey,
          ...(riskPerTrade && { riskPerTrade }),
          ...(maxOpenPositions && { maxOpenPositions }),
          ...(leverage && { leverage }),
        },
      });

      res.json({
        ok: true,
        message: "Strategy updated",
        strategy,
      });
    })
  );

  // ── Exchange Switch: GET /account/exchange/status ────────────────────────
  router.get(
    "/exchange/status",
    asyncHandler(async (req, res) => {
      const { getExchangeStatus } = require("../services/exchangeSwitch");
      const status = await getExchangeStatus(req.userId);
      res.json({ ok: true, ...status });
    })
  );

  // ── Exchange Switch: POST /account/exchange/switch ────────────────────────
  router.post(
    "/exchange/switch",
    asyncHandler(async (req, res) => {
      const { switchExchange } = require("../services/exchangeSwitch");
      const newExchange = (req.body.newExchange || "").toLowerCase();
      const { apiKey, secretKey, passphrase } = req.body;
      if (!newExchange || !apiKey || !secretKey) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "newExchange, apiKey, dan secretKey wajib diisi.",
        });
      }

      const allowedExchanges = cfg.allowedExchanges;
      if (allowedExchanges && !allowedExchanges.includes(newExchange)) {
        return res.status(403).json({
          ok: false,
          statusCode: 403,
          message: `Exchange "${newExchange}" tidak didukung. Hanya ${allowedExchanges.join(", ")} yang tersedia saat ini.`,
        });
      }

      if (stopAllUserBotsInMemory) stopAllUserBotsInMemory(req.userId);

      const result = await switchExchange(req.userId, {
        newExchange,
        apiKey,
        secretKey,
        passphrase,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      await deleteUserBotLogs(req.userId).catch(() => {});
      ExchangeService._clearCaches();

      res.json(result);
    })
  );

  // ── Telegram notification settings ────────────────────────────────────────
  // GET  /account/telegram  → { telegramChatId: string|null, enabled: bool }
  // PUT  /account/telegram  → { telegramChatId } → save per-user chat ID
  // DELETE /account/telegram → clear / disable notifications

  router.get(
    "/telegram",
    asyncHandler(async (req, res) => {
      const user = await prisma.user.findUnique({
        where: { id: req.userId },
        select: { telegramChatId: true },
      });
      res.json({
        ok: true,
        telegramChatId: user?.telegramChatId ?? null,
        enabled: !!(user?.telegramChatId),
        botUsername: "quantara_trading_bot",
      });
    })
  );

  router.put(
    "/telegram",
    asyncHandler(async (req, res) => {
      const { telegramChatId } = req.body;
      if (!telegramChatId || typeof telegramChatId !== "string" || !telegramChatId.trim()) {
        return res.status(400).json({ ok: false, message: "telegramChatId wajib diisi dan tidak boleh kosong." });
      }
      // Basic validation: Telegram chat IDs are numeric strings (may be negative for groups)
      if (!/^-?\d+$/.test(telegramChatId.trim())) {
        return res.status(400).json({ ok: false, message: "Chat ID tidak valid. Harus berupa angka dari Telegram." });
      }
      await prisma.user.update({
        where: { id: req.userId },
        data: { telegramChatId: telegramChatId.trim() },
      });
      res.json({ ok: true, message: "Telegram Chat ID berhasil disimpan. Notifikasi akan dikirim ke akun Anda." });
    })
  );

  router.delete(
    "/telegram",
    asyncHandler(async (req, res) => {
      await prisma.user.update({
        where: { id: req.userId },
        data: { telegramChatId: null },
      });
      res.json({ ok: true, message: "Integrasi Telegram berhasil dinonaktifkan." });
    })
  );

  return router;
};
