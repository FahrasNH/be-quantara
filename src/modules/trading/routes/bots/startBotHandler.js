// ─────────────────────────────────────────────────────────────────────────────
// startBotHandler.js — POST /api/v1/bots/:symbol/start handler (extracted
// verbatim from bots-afs.js; dependencies injected by the router).
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { savedTrendOnly, assertBotStrategySupported } = require("../../../../config/strategyKeyNormalizer");

module.exports = function createStartBotHandler(deps) {
  const { asyncHandler, createBotInstance, createMultiStrategyInstance, sharedClient, getCoordinator, _acquireStartLock, isAllowedSymbol, ALLOWED_SYMBOLS, prisma, AuthService, assertStrategyAllowed, getTierStrategies, getUserTier, shouldAutoEnableGrokConfirm, getMaxConcurrentPositions, ingressNormalizeStrategyKey, isDryRunMode, mergeBotStartOverrides, MULTI_STRATEGY_ENABLED, getPairTierMetrics, pairClassifier, assertBotCap } = deps;
  return asyncHandler(async (req, res) => {
      const userId = req.userId;
      const { symbol } = req.params;
      const { capital, dryRun } = req.body;
      // tpMode: "full" (default) | "partial" — dikontrol FE per bot
      const tpModeRaw = req.body.tpMode;
      const tpMode = tpModeRaw === "partial" ? "partial" : "full"; // whitelist
      // FE lama mengirim strategyKey; FE baru (multi-strategy) tidak. Bedakan keduanya.
      const explicitStrategyKey = req.body.strategyKey;
      // Read the existing bot before choosing the execution mode. When the FE
      // omits dryRun, the persisted bot mode remains authoritative.
      let bot = await prisma.bot.findUnique({
        where: { userId_symbol: { userId, symbol } },
      });
      // Never reinterpret a saved single-strategy bot as the whole tier.
      try {
        if (explicitStrategyKey) assertBotStrategySupported(explicitStrategyKey);
        else if (savedTrendOnly(bot)) assertBotStrategySupported(bot.strategyGroup?.[0] || bot.strategyKey);
      } catch (err) {
        return res.status(400).json({ ok: false, code: err.code, message: err.message });
      }
      const effectiveDryRun = dryRun !== undefined
        ? isDryRunMode(dryRun)
        : (bot?.dryRun ?? true);
      const mode = effectiveDryRun ? "dry" : "live";
      const legacyMonitorOnly = !isAllowedSymbol(symbol);

      // ── Tentukan jalur eksekusi: multi-strategy (otomatis dari tier) vs legacy ──
      // Multi aktif bila flag ON DAN FE tidak memilih strategi manual. Ini
      // berlaku untuk dry-run dan live; dry-run default-nya menjalankan semua
      // component strategy untuk observasi.
      const useMulti = MULTI_STRATEGY_ENABLED && !explicitStrategyKey;

      let strategies;
      if (useMulti) {
        strategies = await getTierStrategies(userId, mode);
        if (!strategies.length) {
          return res.status(400).json({
            ok: false,
            statusCode: 400,
            message: `Tier kamu belum punya strategi yang siap dijalankan pada mode ${mode}.`,
          });
        }
      } else {
        // Legacy: entitlement check untuk strategi tunggal yang dipilih.
        const strategyKey = ingressNormalizeStrategyKey(explicitStrategyKey || "SMART_MONEY_CONCEPTS", {
          source: "bots-afs.create",
          mode: effectiveDryRun ? "dry" : "live",
        });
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
          if (!strategies.length) strategies = ["MEAN_REVERSION"];
        }
      }

      // Pair-tier strategy blocking is live-only. Dry-run keeps all 12
      // component strategies so the observation run remains comparable.

      // Build strategy warning if pair tier is not LIQUID
      let strategyWarning = pairClass.tier !== "LIQUID"
        ? `${symbol} adalah pair ${pairClass.tier} (risiko ${pairClass.riskLevel}). SL diperlebar ${tierOverrides.slMultiplier}×, ukuran posisi dikurangi ke ${Math.round(tierOverrides.positionSizeAdjustment * 100)}%.`
        : null;
      if (legacyMonitorOnly) {
        strategyWarning = `${symbol} di luar allowlist platform — mode monitor-only (tidak buka posisi baru). Tutup posisi lalu hapus bot.`;
      }

      const capitalPerStrategy = (capital || 500) / strategies.length;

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
        capitalPerStrategy: useMulti ? capitalPerStrategy : 0,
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
            capital: capital || 500,
            ...botData,
            grokConfirmEnabled: grokAuto,
          },
        });
      } else {
        bot = await prisma.bot.update({
          where: { userId_symbol: { userId, symbol } },
          data: {
            capital: capital || bot.capital,
            ...botData,
            ...(grokAuto && !bot.grokConfirmEnabled ? { grokConfirmEnabled: true } : {}),
          },
        });
      }

      // Sprint 14 HALT: never arm BREAKOUT_RETEST live, even when
      // strategyKey is omitted from body (existing bot or multi-tier path).
      {
        const { isBsBrHaltedKey } = require("../../../config/strategies");
        const dryMode = botData.dryRun === true;
        const haltedInPool = strategies.filter((s) => isBsBrHaltedKey(s));
        if (!dryMode && haltedInPool.length) {
          return res.status(403).json({
            ok: false,
            statusCode: 403,
            message:
              `Strategi ${haltedInPool.join(", ")} di-HALT (Sprint 14: expectancy negatif). ` +
              `Hanya Dry Run / backtest sampai re-test gate lolos.`,
            code: "STRATEGY_DRYRUN_ONLY",
            strategies: haltedInPool,
          });
        }
        if (bot && !dryMode && isBsBrHaltedKey(bot.strategyKey)) {
          return res.status(403).json({
            ok: false,
            statusCode: 403,
            message:
              `Bot ${symbol} memakai ${bot.strategyKey} yang di-HALT (Sprint 14). ` +
              `Ubah strategy atau jalankan Dry Run saja.`,
            code: "STRATEGY_DRYRUN_ONLY",
            strategy: bot.strategyKey,
          });
        }
      }

      // ── Resolve exchange + credentials (dibutuhkan gate margin & start) ──────
      const { getExchangeCredentials } = require("../services/userExchange");
      const { getConnectedExchange } = require("../services/ExchangeService");
      const connectedExchange = await getConnectedExchange(userId);
      const creds = await getExchangeCredentials(userId, connectedExchange || "bitget");

      const decryptedApiKey     = creds?.apiKey;
      const decryptedApiSecret  = creds?.apiSecret;
      const decryptedPassphrase = creds?.apiPassphrase;
      const exchangeType = (connectedExchange || "bitget").toLowerCase();

      if (!decryptedApiKey || !decryptedApiSecret) {
        return res.status(400).json({
          ok: false,
          statusCode: 400,
          message: "API Key exchange belum dikonfigurasi. Tambahkan di Settings → API Keys.",
        });
      }

      if (exchangeType === "okx" && !decryptedPassphrase) {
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
          try {
            const bal = await getCachedBalance(userId, exchangeType, {
              apiKey: decryptedApiKey, apiSecret: decryptedApiSecret, apiPassphrase: decryptedPassphrase,
            });
            equity = (bal?.equity > 0 ? bal.equity : bal?.available) || 0;
          } catch (e) {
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
          coordinator.setAccountEquity(equity);

          const verdict = coordinator.canStartBot({ capital: bot.capital, exceptSymbol: symbol });
          if (!verdict.ok) {
            return res.status(400).json({
              ok: false,
              statusCode: 400,
              message: `Margin akun tidak cukup untuk start bot ${symbol}. ${verdict.reason}. ` +
                       `Kurangi modal, stop bot lain, atau top up balance ${exName}.`,
              available: verdict.remaining,
              required: bot.capital,
            });
          }

          // Reserve lebih awal — di bawah lock — agar start serentak saling lihat.
          if (useMulti) {
            coordinator.reserveGroup(userId, symbol, strategies, bot.capital);
          } else {
            coordinator.reserve(`${userId}:${symbol}`, { symbol, margin: bot.capital });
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
    });
};
