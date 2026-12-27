// ─────────────────────────────────────────────────────────────────────────────
// grokHandlers.js — Grok AI / Grok News / Grok Confirm gate cycles for
// BotEngine. Extracted from BotEngine.js; receives the engine instance as the
// first argument so behavior (and `this`-based state) is unchanged.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const cfg = require("../../../../config/env");
const GrokTradingService = require("../../../research/services/GrokTradingService");
const GrokNewsTradingService = require("../../../research/services/GrokNewsTradingService");
const GrokConfirmService = require("../../../research/services/GrokConfirmService");
const { GROK_CONFIRM_STRATEGIES } = require("../../../../core/execution-engine");

async function tickGrokNewsAi(engine, price, indicators, lastIdx, htfCandlesCache) {
    const cycleMs = cfg.GROK_NEWS_CYCLE_MS;
    const now = Date.now();
    if (engine._lastGrokNewsCallAt && now - engine._lastGrokNewsCallAt < cycleMs) return;
    engine._lastGrokNewsCallAt = now;

    if (engine.config.dryRun !== true) {
      engine._log("error", `[GROK NEWS] Strategi dry-run ditolak pada mode live — tidak ada order dikirim`);
      return;
    }
    if (engine.config.legacyMonitorOnly || engine.state.openPositions.length > 0) return;
    if (!GrokNewsTradingService.isEnabled() || !GrokNewsTradingService.client.isConfigured) {
      engine._log("info", "[GROK NEWS] Menunggu konfigurasi GROK_NEWS_TRADING_ENABLED, XAI_API_KEY, dan news API");
      return;
    }

    const atr = Number(indicators?.atr?.[lastIdx]);
    if (!(atr > 0) || !(Number(price) > 0)) {
      engine._log("info", "[GROK NEWS] Menunggu ATR/harga yang valid");
      return;
    }

    let news;
    try {
      news = await GrokNewsTradingService.newsClient.getHighImpactNews({
        symbol: engine.config.symbol,
      });
    } catch (err) {
      const diagnostics = err?.diagnostics || GrokNewsTradingService.newsClient.lastDiagnostics;
      const detail = diagnostics
        ? ` — feed ${diagnostics.successfulFeeds}/${diagnostics.feedRequests} OK, `
          + `search ${diagnostics.successfulSearches}/${diagnostics.searchQueries}`
        : "";
      engine._log("warn", `[GROK NEWS] News API gagal — fail-closed: ${err.message}${detail}`);
      return;
    }
    if (!Array.isArray(news) || news.length === 0) {
      const diagnostics = GrokNewsTradingService.newsClient.lastDiagnostics;
      const detail = diagnostics
        ? ` — feed ${diagnostics.successfulFeeds}/${diagnostics.feedRequests} OK, `
          + `search ${diagnostics.successfulSearches}/${diagnostics.searchQueries}, raw ${diagnostics.rawArticles}`
        : "";
      engine._log("info", `[GROK NEWS] Tidak ada news makro fresh untuk ${engine.config.symbol} — skip entry${detail}`);
      return;
    }

    let currentPrice = Number(price);
    try {
      const ticker = await engine.client.getTicker(engine.config.symbol);
      if (Number(ticker?.last) > 0) currentPrice = Number(ticker.last);
    } catch (err) {
      engine._log("warn", `[GROK NEWS] Ticker gagal — gunakan candle terkonfirmasi: ${err.message}`);
    }
    engine.state.lastPrice = currentPrice;

    const gate = engine._checkRiskGates(atr, currentPrice);
    if (!gate.ok) {
      if (engine._shouldLogDecision()) engine._log("info", `[GROK NEWS] Entry ditahan — ${gate.reason}`);
      return;
    }

    let multiTfCandles = {};
    try {
      multiTfCandles = await engine._fetchMultiTfCandles(["5m", "15m", "1h", "4h"]);
    } catch (err) {
      engine._log("warn", `[GROK NEWS] Gagal fetch multi-TF: ${err.message}`);
    }
    if (htfCandlesCache?.length && !multiTfCandles["1h"]) {
      multiTfCandles["1h"] = htfCandlesCache;
    }

    const grokCtx = {
      symbol: engine.config.symbol,
      price: currentPrice,
      indicators,
      lastIdx,
      multiTfCandles,
      htfCandles: htfCandlesCache,
      news,
      minConfidenceEntry: cfg.GROK_NEWS_MIN_CONFIDENCE_ENTRY,
      minConfidenceTpSl: cfg.GROK_NEWS_MIN_CONFIDENCE_TP_SL,
      atrMinMult: cfg.GROK_NEWS_ATR_MIN_MULT,
      minRiskReward: cfg.GROK_NEWS_MIN_RISK_REWARD,
      atr,
      leverage: engine.config.leverage,
      riskPerTrade: engine.config.riskPerTrade,
      maxConcurrentPositions: engine.config.maxPositions,
      account: {
        balance: engine.state.capital,
        openPositions: [],
        unrealizedPnl: 0,
      },
      hasOpenPosition: false,
      botId: engine.config.botId,
      userId: engine.config.userId,
    };

    try {
      const decision = await GrokNewsTradingService.requestTradeDecision(grokCtx);
      if (!decision || !decision.valid) {
        if (decision?.rejected) engine._log("info", `[GROK NEWS] Sinyal ditolak — ${decision.rejected}`);
        return;
      }
      if (!decision.entryAllowed) {
        engine._log("info", `[GROK NEWS] TP/SL valid, entry ditolak — confidence ${decision.confidence}/${grokCtx.minConfidenceEntry}`);
        return;
      }
      if (decision.newsId && engine._newsTradeKeys.has(String(decision.newsId))) {
        engine._log("info", `[GROK NEWS] News ${decision.newsId} sudah pernah diperdagangkan — skip duplicate`);
        return;
      }

      const opened = await engine._openPositionWithExplicitTpSl(decision, currentPrice, atr, {
        source: "GROK_NEWS",
        eventType: decision.eventType,
        newsId: decision.newsId,
        news,
      });
      if (opened === true && decision.newsId) {
        engine._newsTradeKeys.add(String(decision.newsId));
        while (engine._newsTradeKeys.size > 100) {
          engine._newsTradeKeys.delete(engine._newsTradeKeys.values().next().value);
        }
        engine.state.lastSignal = decision.side;
        engine._log(
          "trade",
          `[GROK NEWS] ${decision.side} ${engine.config.symbol} | ${decision.eventType} | `
          + `conf ${decision.confidence}/10 | TP ${decision.take_profit} | SL ${decision.stop_loss}`,
        );
      }
    } catch (err) {
      const level = err?.code?.startsWith("XAI_") ? "warn" : "error";
      const code = err?.code ? ` [${err.code}]` : "";
      engine._log(level, `[GROK NEWS] Request trade gagal${code} — fail-closed: ${err.message}`);
    }
  }

  /**
   * Siklus Grok AI — evaluasi posisi terbuka + entry baru dengan TP/SL eksplisit.
   */
async function tickGrokAi(engine, price, indicators, lastIdx, htfCandlesCache) {
    const cycleMs = cfg.GROK_TRADING_CYCLE_MS;
    const now = Date.now();
    if (engine._lastGrokCallAt && now - engine._lastGrokCallAt < cycleMs) {
      return;
    }

    const atr = indicators.atr[lastIdx];
    const gate = engine._checkRiskGates(atr, price);

    let multiTfCandles = {};
    try {
      multiTfCandles = await engine._fetchMultiTfCandles(["1m", "5m", "15m", "30m", "1h", "4h"]);
    } catch (err) {
      engine._log("warn", `[GROK] Gagal fetch multi-TF: ${err.message}`);
    }

    const grokCtx = {
      symbol: engine.config.symbol,
      price,
      indicators,
      lastIdx,
      multiTfCandles,
      htfCandles: htfCandlesCache,
      minConfidenceEntry: engine.config.minConfidenceEntry ?? cfg.GROK_TRADING_MIN_CONFIDENCE_ENTRY,
      minConfidenceTpSl:  engine.config.minConfidenceTpSl  ?? cfg.GROK_TRADING_MIN_CONFIDENCE_TP_SL,
      atrMinMult:         engine.config.atrMinMult ?? 1.0,
      minRiskReward:      engine.config.minRiskReward ?? 1.2,
      atr,
      leverage:           engine.config.leverage,
      riskPerTrade:       engine.config.riskPerTrade,
      maxConcurrentPositions: engine.config.maxPositions,
      account: {
        balance: engine.state.capital,
        openPositions: engine.state.openPositions.map(p => ({
          side: p.side, entry: p.entry, sl: p.sl, tp: p.tp,
        })),
        unrealizedPnl: engine.state.openPositions.reduce((s, p) => s + (p.unrealizedPL || 0), 0),
      },
      hasOpenPosition: engine.state.openPositions.length > 0,
      botId: engine.config.botId,
      userId: engine.config.userId,
    };

    engine._lastGrokCallAt = now;

    if (engine.state.openPositions.length > 0) {
      const pos = engine.state.openPositions[0];
      try {
        const action = await GrokTradingService.requestPositionAction({ ...grokCtx, position: pos });
        if (action?.action === "CLOSE") {
          engine._log("trade", `[GROK] Tutup posisi — ${action.reasoning || "AI decision"}`);
          await engine._closePosition("GROK_AI_DECISION", price);
          return;
        }
      } catch (err) {
        engine._log("error", `[GROK] Evaluasi posisi gagal: ${err.message}`);
      }
    }

    if (engine.state.openPositions.length >= engine.config.maxPositions) return;
    if (!gate.ok) {
      if (engine._shouldLogDecision()) {
        engine._log("info", `[GROK] Belum entry — ${gate.reason}`);
      }
      return;
    }

    try {
      const decision = await GrokTradingService.requestTradeDecision(grokCtx);
      if (!decision || !decision.valid) {
        if (decision?.rejected) {
          engine._log("info", `[GROK] Sinyal ditolak — ${decision.rejected}`);
        }
        return;
      }

      if (!decision.entryAllowed) {
        engine._log("info",
          `[GROK] TP/SL valid (conf ${decision.confidence}) — entry ditolak, perlu conf >= ${grokCtx.minConfidenceEntry}`
        );
        return;
      }

      const logLine =
        `[GROK] ${decision.side} ${engine.config.symbol} | conf ${decision.confidence}/10 | ` +
        `TP ${decision.take_profit} | SL ${decision.stop_loss}` +
        (decision.reasoning ? ` | ${decision.reasoning}` : "");
      engine._log("trade", logLine);

      const grokDryRun = engine.config.dryRun || cfg.GROK_TRADING_DRY_RUN;
      if (grokDryRun) {
        engine._log("info",
          `[GROK DRY-RUN] ${decision.side} conf=${decision.confidence} TP=${decision.take_profit} SL=${decision.stop_loss}`
        );
        return;
      }

      await engine._openPositionWithExplicitTpSl(decision, price, atr);
    } catch (err) {
      engine._log("error", `[GROK] Request trade gagal: ${err.message}`);
    }
  }

  /**
   * Buka posisi dengan TP/SL absolut dari respons Grok (bukan ATR×RR default).
   */
async function openPositionWithExplicitTpSl(engine, decision, price, atr, context = {}) {
    const { side, take_profit, stop_loss, confidence, reasoning } = decision;
    const slDist = Math.abs(price - stop_loss);
    const tpDist = Math.abs(take_profit - price);

    const indicatorSnapshot = {
      source: context.source || "GROK_AI",
      confidence,
      reasoning,
      grokTp: take_profit,
      grokSl: stop_loss,
      newsEventType: context.eventType ?? null,
      newsId: context.newsId ?? null,
      news: Array.isArray(context.news) ? context.news.slice(0, 20) : null,
      htfTrend: engine.state.htfTrend ?? null,
      strategy: engine.config.strategyKey,
      atr: atr != null ? parseFloat(Number(atr).toFixed(4)) : null,
    };

    return engine._handleSignal(side, price, atr, indicatorSnapshot, {
      slDist,
      tpDist,
      slPrice: stop_loss,
      tpPrice: take_profit,
    });
  }

  /**
   * Mode B — Grok Confirm Gate: konfirmasi entry + optional TP adjust (SL tetap rules).
   * @returns {{ signal: string|null, signalOptions: object }}
   */
async function applyGrokConfirmGate(engine, signal, price, atr, indicatorSnapshot, signalOptions) {
    const noop = { signal, signalOptions };

    if (
      !signal ||
      !cfg.GROK_CONFIRM_ENABLED ||
      !engine.config.grokConfirmEnabled ||
      engine.config.strategyKey === "GROK_AI_TRADING" ||
      !GROK_CONFIRM_STRATEGIES.has(engine.config.strategyKey)
    ) {
      return noop;
    }

    const slDist = signalOptions.slDist;
    const tpDist = signalOptions.tpDist;
    const slPrice = signal === "LONG" ? price - slDist : price + slDist;
    const tpRules = signal === "LONG" ? price + tpDist : price - tpDist;

    let signalReason = "";
    if (indicatorSnapshot.afComponent) {
      signalReason =
        `Component ${indicatorSnapshot.afComponent}, votes ${JSON.stringify(indicatorSnapshot.afVotes ?? {})}, ` +
        `marketCond ${indicatorSnapshot.afMarketCond ?? "N/A"}`;
    }

    try {
      const confirm = await GrokConfirmService.requestConfirmation({
        symbol: engine.config.symbol,
        strategyKey: engine.config.strategyKey,
        side: signal,
        price,
        atr,
        sl_rules: slPrice,
        tp_rules: tpRules,
        indicatorSnapshot,
        htfTrend: engine.state.htfTrend,
        signalReason,
        minConfidenceEntry: engine.config.grokConfirmMinEntry ?? cfg.GROK_CONFIRM_MIN_CONFIDENCE_ENTRY,
        minTpConfidence: engine.config.grokConfirmMinTp ?? cfg.GROK_CONFIRM_MIN_TP_CONFIDENCE,
        userId: engine.config.userId,
        botId: engine.config.botId,
      });

      if (confirm.failOpen) {
        engine._log("warn", `[GROK CONFIRM] API error — fail-open, lanjut dengan SL/TP rules`);
        return noop;
      }

      if (!confirm?.confirm_entry) {
        engine._log("info",
          `[GROK CONFIRM] REJECT entry — conf ${confirm?.confidence ?? 0}/10` +
          (confirm?.reasoning ? ` | ${confirm.reasoning}` : "")
        );
        return { signal: null, signalOptions };
      }

      const tpRejectAction = engine.config.grokConfirmTpRejectAction ?? cfg.GROK_CONFIRM_TP_REJECT_ACTION;

      if (!confirm.tp_approved && tpRejectAction === "skip") {
        engine._log("info",
          `[GROK CONFIRM] REJECT TP — ${confirm.tp_reasoning || "not approved"}`
        );
        return { signal: null, signalOptions };
      }

      let finalTp = tpRules;
      const useGrokTp = engine.config.grokConfirmTpAdjust !== false &&
        confirm.tp_approved &&
        confirm.suggested_tp != null &&
        Number.isFinite(confirm.suggested_tp);

      if (useGrokTp) {
        finalTp = GrokConfirmService.resolveTakeProfit({
          tpRules,
          suggestedTp: confirm.suggested_tp,
          side: signal,
          price,
          atr,
          bandPct: engine.config.grokConfirmTpBandPct ?? cfg.GROK_CONFIRM_TP_ADJUST_BAND_PCT,
          maxAtrMult: cfg.GROK_CONFIRM_TP_MAX_ATR_MULT,
        });
      } else if (!confirm.tp_approved && tpRejectAction === "use_rules_tp") {
        finalTp = tpRules;
      }

      const rrCheck = GrokConfirmService.validateRiskReward({
        side: signal,
        price,
        slPrice,
        tpPrice: finalTp,
        minRiskReward: engine.config.minRiskReward ?? 1.2,
      });
      if (!rrCheck.valid) {
        engine._log("info",
          `[GROK CONFIRM] REJECT — R:R ${rrCheck.riskReward} < min setelah TP adjust`
        );
        return { signal: null, signalOptions };
      }

      const nextOptions = {
        ...signalOptions,
        tpDist: Math.abs(finalTp - price),
        tpMode: confirm.tp_mode ?? "full",
      };

      const tpModeLabel = (confirm.tp_mode ?? "full") === "partial" ? "Partial TP" : "Full TP";
      const tpNote = finalTp !== tpRules
        ? `TP ${tpRules.toFixed(2)}→${finalTp.toFixed(2)} (Grok adjust)`
        : `TP ${finalTp.toFixed(2)} (rules)`;

      // Detail Grok masuk kartu ENTRY terpadu — bukan log INFO terpisah (UX Bot Logs).
      indicatorSnapshot.grokConfirm = {
        confidence: confirm.confidence,
        tp_confidence: confirm.tp_confidence,
        tp_mode: confirm.tp_mode,
        tp_mode_confidence: confirm.tp_mode_confidence,
        reasoning: confirm.reasoning,
        tp_reasoning: confirm.tp_reasoning,
        tp_rules: tpRules,
        tp_final: finalTp,
        sl_rules: slPrice,
        tp_mode_label: tpModeLabel,
        tp_note: tpNote,
      };

      return { signal, signalOptions: nextOptions };
    } catch (err) {
      if (cfg.GROK_CONFIRM_FAIL_MODE === "open") {
        engine._log("warn", `[GROK CONFIRM] Error — fail-open: ${err.message}`);
        return noop;
      }
      engine._log("error", `[GROK CONFIRM] Error — skip trade: ${err.message}`);
      return { signal: null, signalOptions };
    }
  }

  /**
   * Tutup posisi terbuka pertama (market) — dipakai Grok position_actions CLOSE.
   */

module.exports = {
  tickGrokNewsAi,
  tickGrokAi,
  openPositionWithExplicitTpSl,
  applyGrokConfirmGate,
};
