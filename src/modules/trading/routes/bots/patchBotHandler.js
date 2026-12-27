// ─────────────────────────────────────────────────────────────────────────────
// patchBotHandler.js — PATCH /api/v1/bots/:symbol/config handler (extracted
// verbatim from bots-afs.js; dependencies injected by the router).
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

module.exports = function createPatchBotHandler(deps) {
  const { asyncHandler, getBot, removeBotInstance, prisma, AuthService, assertStrategyAllowed, ingressNormalizeStrategyKey, DRY_RUN_NEWS_STRATEGY_KEY, DRY_RUN_COMPONENT_STRATEGIES } = deps;
  return asyncHandler(async (req, res) => {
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

      // A paper bot normally runs the complete component pool. Keep legacy
      // single-strategy records compatible while they are edited.
      if (bot.dryRun) {
        const group = Array.isArray(bot.strategyGroup) && bot.strategyGroup.length > 0
          ? bot.strategyGroup
          : DRY_RUN_COMPONENT_STRATEGIES;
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
        if (bot.dryRun && canonicalKey !== DRY_RUN_NEWS_STRATEGY_KEY
          && !DRY_RUN_COMPONENT_STRATEGIES.includes(canonicalKey)) {
          return res.status(400).json({
            ok: false,
            statusCode: 400,
            message: `Strategi ${canonicalKey} tidak tersedia untuk Dry Run.`,
            code: "DRY_RUN_STRATEGY_INVALID",
          });
        }
        try {
          if (!bot.dryRun) await assertStrategyAllowed(userId, canonicalKey);
        } catch (e) {
          return res.status(e.status).json(e.body);
        }
        data.strategyKey = canonicalKey;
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
    });
};
