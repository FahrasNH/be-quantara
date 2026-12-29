"use strict";

const { buildSignals, DAY } = require("./btcP1Signals");

const CANDIDATE_CONFIGS = Object.freeze({
  "swing-correction-30d": Object.freeze({
    candidateId: "BTC_P1_SWING_CORRECTION30_RESEARCH_V1",
    swingCorrectionDays: 30,
    intradayBreakoutQuality: null,
    status: "RESEARCH_ONLY",
  }),
  "intraday-breakout-quality": Object.freeze({
    candidateId: "BTC_P1_INTRADAY_BREAKOUT_BODY02_EXT15_RESEARCH_V1",
    swingCorrectionDays: null,
    intradayBreakoutQuality: Object.freeze({ minBodyAtr: 0.2, maxExtensionAtr: 1.5 }),
    status: "RESEARCH_ONLY",
  }),
  combined: Object.freeze({
    candidateId: "BTC_P1_SWING_CORRECTION30_INTRADAY_BODY02_EXT15_RESEARCH_V1",
    swingCorrectionDays: 30,
    intradayBreakoutQuality: Object.freeze({ minBodyAtr: 0.2, maxExtensionAtr: 1.5 }),
    status: "RESEARCH_ONLY",
  }),
});

function resolveCandidateConfig(candidate) {
  const config = typeof candidate === "string" ? CANDIDATE_CONFIGS[candidate] : candidate;
  if (!config || config.status !== "RESEARCH_ONLY") {
    throw new RangeError("Unknown BTC P1 research candidate");
  }
  if (config.swingCorrectionDays != null &&
      (!Number.isInteger(config.swingCorrectionDays) || config.swingCorrectionDays < 1)) {
    throw new RangeError("Swing correction lookback must be a positive integer");
  }
  const quality = config.intradayBreakoutQuality;
  if (quality != null && (
    !Number.isFinite(quality.minBodyAtr) || quality.minBodyAtr < 0 ||
    !Number.isFinite(quality.maxExtensionAtr) || quality.maxExtensionAtr < 0
  )) {
    throw new RangeError("Intraday breakout quality thresholds must be finite and non-negative");
  }
  return config;
}

function hasOpposingDailyCorrection(signal, daily, lookbackDays) {
  if (!signal || signal.leg !== "Swing" || !["LONG", "SHORT"].includes(signal.side) ||
      !Number.isSafeInteger(signal.dayClosedAt) || !Number.isSafeInteger(signal.decision) ||
      signal.dayClosedAt > signal.decision || !Array.isArray(daily)) return false;

  const byTimestamp = new Map(daily.map(candle => [candle.timestamp, candle]));
  const latest = byTimestamp.get(signal.dayClosedAt - DAY);
  if (!latest || latest.timestamp + DAY !== signal.dayClosedAt) return false;
  const reference = byTimestamp.get(latest.timestamp - lookbackDays * DAY);
  if (!reference || !Number.isFinite(latest.close) || !Number.isFinite(reference.close)) return false;
  return signal.side === "LONG" ? latest.close < reference.close : latest.close > reference.close;
}

function applySwingCorrectionFilter(signals, daily, lookbackDays) {
  if (!Array.isArray(signals)) throw new TypeError("Signals must be an array");
  if (!Array.isArray(daily)) throw new TypeError("Daily candles must be an array");
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1) {
    throw new RangeError("Swing correction lookback must be a positive integer");
  }

  return signals.map(signal => {
    if (signal.unavailable || signal.leg !== "Swing") return signal;
    if (hasOpposingDailyCorrection(signal, daily, lookbackDays)) return signal;
    return {
      ...signal,
      unavailable: true,
      filterReason: `SWING_NO_OPPOSING_${lookbackDays}D_CORRECTION`,
    };
  });
}

function buildP1CandidateSignals(inputs, candidate) {
  const config = resolveCandidateConfig(candidate);
  const signals = buildSignals({
    ...inputs,
    intradayBreakoutQuality: config.intradayBreakoutQuality,
  });
  if (config.swingCorrectionDays == null) return signals;
  return applySwingCorrectionFilter(signals, inputs.daily, config.swingCorrectionDays);
}

module.exports = {
  CANDIDATE_CONFIGS,
  resolveCandidateConfig,
  hasOpposingDailyCorrection,
  applySwingCorrectionFilter,
  buildP1CandidateSignals,
};
