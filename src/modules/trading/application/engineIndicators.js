// ─────────────────────────────────────────────────────────────────────────────
// engineIndicators.js — indicator helpers shared by BotEngine and
// AdaptiveStrategyEngine (entry-TF indicators + HTF raw-context attachment).
// Single source for the calcIndicators/ADX/HTF block that used to be copied
// into both _tick() implementations (parity guaranteed).
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { calcIndicators, calcEMA, calcATR, calcADX } = require("../../../core/analytics-engine/indicators");
const { isMeanReversionKey } = require("../../../core/execution-engine");

/**
 * Entry-timeframe indicator bundle with the configured periods. Adds the ADX
 * regime-gate series (indicators.adx) for MEAN_REVERSION-family strategies.
 */
function computeEntryIndicators(candles, config = {}, { strategyKey = null } = {}) {
  const indicators = calcIndicators(candles, {
    emaFast: config.emaFast,
    emaSlow: config.emaSlow,
    emaTrend: config.emaTrend,
    rsiPeriod: config.rsiPeriod,
    atrPeriod: config.atrPeriod,
  });

  const key = strategyKey ?? config.strategyKey;
  if (isMeanReversionKey(key) || isMeanReversionKey(config.signalType)) {
    indicators.adx = calcADX(indicators.highs, indicators.lows, indicators.closes, 14).adx;
  }
  return indicators;
}

/**
 * Attach raw HTF context (last CLOSED HTF bar — same convention as
 * detectHTFTrend) to `indicators` for TS structure gates and strength filters.
 * Mutates `indicators` and returns htfTrendStrength (null if insufficient data).
 */
function attachHtfContext(indicators, htfCandlesCache, config = {}) {
  if (!(htfCandlesCache?.length >= 30)) return null;

  const hLast = htfCandlesCache.length - 2;
  const hCloses = htfCandlesCache.map(c => c.close);
  const hHighs = htfCandlesCache.map(c => c.high);
  const hLows = htfCandlesCache.map(c => c.low);
  const hOpens = htfCandlesCache.map(c => c.open);
  const hTimestamps = htfCandlesCache.map(c => c.timestamp ?? c.openTime ?? c.time ?? null);
  const hEmaF = calcEMA(hCloses, config.htfEmaFast)[hLast];
  const hEmaS = calcEMA(hCloses, config.htfEmaSlow)[hLast];
  const hAtrArr = calcATR(hHighs, hLows, hCloses, config.atrPeriod || 14);
  const hAtr = hAtrArr[hLast];

  let htfTrendStrength = null;
  if (hAtr > 0) htfTrendStrength = Math.min(Math.abs(hEmaF - hEmaS) / hAtr, 1.0);

  indicators.highsHTF = hHighs;
  indicators.lowsHTF = hLows;
  indicators.closesHTF = hCloses;
  indicators.opensHTF = hOpens;
  indicators.timestampsHTF = hTimestamps;
  indicators.atrHTF = hAtrArr;
  return htfTrendStrength;
}

module.exports = { computeEntryIndicators, attachHtfContext };
