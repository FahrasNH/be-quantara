"use strict";

// P1.3/P1.4 are offline research hypotheses. Keep this module out of BotEngine,
// exchange adapters, and production strategy selection.
const { calcIndicators } = require("../../../core/analytics-engine/indicators");
const { computeDailyTrendStrength } = require("../../../core/signal-engine/dailyRegimeGate");
const {
  COSTS, USD_PER_CONTRACT, planP1,
} = require("../../../core/strategy-engine/ts/btcP1");
const { buildSignals, DAY } = require("./btcP1Signals");
const { replayBook } = require("./btcP1Book");

const M15 = 15 * 60 * 1000;
const WINDOW = 20;
const CHOP_MAX_STRENGTH = 0.5;
const Z_THRESHOLD = 1.8;
const STOP_ATR = 1.5;
const RISK_FRACTION = 0.00175;
const MAX_HOLD_MS = DAY;
const CONTRACT_DENOMINATIONS = Object.freeze([100, 10, 1]);
const STATUS = "RESEARCH_ONLY";

function choppySetup(candles, index, atr, dailyStrength) {
  if (!Array.isArray(candles) || !Number.isInteger(index) ||
      index < WINDOW - 1 || index >= candles.length ||
      !Number.isFinite(dailyStrength) || dailyStrength < 0 ||
      dailyStrength >= CHOP_MAX_STRENGTH ||
      !Number.isFinite(atr) || atr <= 0) return null;
  const candle = candles[index];
  if (!candle || !Number.isSafeInteger(candle.timestamp) ||
      ![candle.open, candle.high, candle.low, candle.close].every(Number.isFinite) ||
      candle.low <= 0 || candle.low > Math.min(candle.open, candle.close) ||
      candle.high < Math.max(candle.open, candle.close)) return null;

  const window = candles.slice(index - WINDOW + 1, index + 1);
  if (window.some((bar, i) => !Number.isFinite(bar.close) || bar.close <= 0 ||
      !Number.isSafeInteger(bar.timestamp) ||
      bar.timestamp !== candle.timestamp - (WINDOW - 1 - i) * M15)) return null;
  const mean = window.reduce((sum, bar) => sum + bar.close, 0) / WINDOW;
  const variance = window.reduce((sum, bar) => sum + (bar.close - mean) ** 2, 0) / WINDOW;
  const standardDeviation = Math.sqrt(variance);
  if (!(standardDeviation > 0)) return null;

  const zScore = (candle.close - mean) / standardDeviation;
  const side = zScore <= -Z_THRESHOLD && candle.close > candle.open ? "LONG" :
    zScore >= Z_THRESHOLD && candle.close < candle.open ? "SHORT" : null;
  if (!side) return null;
  const sign = side === "LONG" ? 1 : -1;
  if ((mean - candle.close) * sign < 0.75 * STOP_ATR * atr) return null;
  return { side, mean, zScore, atr, close: candle.close };
}

function buildChoppySignals({ m15, daily }) {
  if (!Array.isArray(m15) || !Array.isArray(daily)) {
    throw new TypeError("M15 and daily candle arrays are required");
  }
  const strengths = computeDailyTrendStrength({
    high: daily.map(candle => candle.high),
    low: daily.map(candle => candle.low),
    close: daily.map(candle => candle.close),
  });
  const dayIndex = new Map(daily.map((bar, index) => [bar.timestamp, index]));
  const { atr } = calcIndicators(m15, { withMACD: false });
  const signals = [];

  for (let i = WINDOW - 1; i < m15.length; i++) {
    const bar = m15[i];
    if (!Number.isSafeInteger(bar.timestamp) || bar.timestamp % M15 !== 0) continue;
    // A signal can use D-1 only; the daily bar containing this M15 candle is open.
    const priorDay = Math.floor(bar.timestamp / DAY) * DAY - DAY;
    const day = dayIndex.get(priorDay);
    if (day == null || day < 20 || daily[day].timestamp + DAY > bar.timestamp) continue;
    const setup = choppySetup(m15, i, atr[i], strengths[day]);
    if (!setup) continue;
    signals.push({
      leg: "Choppy", decision: bar.timestamp + M15,
      side: setup.side, close: setup.close, atr: setup.atr,
      mean: setup.mean, zScore: setup.zScore, dailyStrength: strengths[day],
      sourceClosedAt: bar.timestamp + M15, dayClosedAt: daily[day].timestamp + DAY,
      status: STATUS,
    });
  }
  return signals;
}

function planChoppy(signal, actualEntry) {
  if (!signal || signal.leg !== "Choppy" || signal.status !== STATUS ||
      !["LONG", "SHORT"].includes(signal.side) ||
      ![signal.close, signal.atr, signal.mean].every(value => Number.isFinite(value) && value > 0)) return null;
  const sign = signal.side === "LONG" ? 1 : -1;
  const entry = actualEntry ?? signal.close;
  if (!Number.isFinite(entry) || entry <= 0) return null;
  const gap = STOP_ATR * signal.atr;
  const stop = entry - sign * gap;
  const target = signal.mean;
  if (stop <= 0 || target <= 0 || (target - entry) * sign < 0.75 * gap) return null;
  const riskBtc = USD_PER_CONTRACT * Math.abs(1 / entry - 1 / stop);
  if (!Number.isFinite(riskBtc) || riskBtc <= 0) return null;
  return {
    profileId: "BTC_CHOPPY_Z18_REVERSAL_RESEARCH_V1",
    leg: "Choppy", side: signal.side, sign, entry, stop, target, limit: false,
    riskBtc, riskFraction: RISK_FRACTION,
    plannedRR: Math.abs(target - entry) / gap,
    maxHoldMs: MAX_HOLD_MS,
  };
}

function researchPlanner(signal, swing, actualEntry) {
  if (signal.leg !== "Choppy") return planP1(signal, swing, actualEntry);
  return planChoppy(signal, actualEntry);
}

function compareToBaseline(book, baseline) {
  return {
    deltaBtc: book.summary.equityBtc - baseline.summary.equityBtc,
    deltaReturn: book.summary.returnBtc - baseline.summary.returnBtc,
    deltaMaxDD: book.summary.maxDD - baseline.summary.maxDD,
    deltaUnderwaterDays: book.summary.longestUnderwaterDays - baseline.summary.longestUnderwaterDays,
  };
}

function runP13P14({ inputs, from, until, initialBtc, costs = COSTS.base }) {
  if (!inputs || !Array.isArray(inputs.bars)) throw new TypeError("Missing replay inputs");
  const p1Signals = buildSignals(inputs);
  const baselineArgs = {
    bars: inputs.bars, signals: p1Signals, from, until, initialBtc, costs,
  };
  const baseline = replayBook(baselineArgs);
  const sizing = {};

  for (const contractUsd of CONTRACT_DENOMINATIONS) {
    const book = replayBook({ ...baselineArgs, contractUsd });
    sizing[contractUsd] = {
      book,
      belowMinimum: book.orders.filter(order => order.state === "BELOW_MINIMUM").length,
      comparisonTo100Usd: compareToBaseline(book, baseline),
    };
  }

  const choppySignals = buildChoppySignals(inputs);
  // Keep P1 first when both candidates signal on the same close. Both share
  // replayBook's single position slot and risk guards.
  const combinedSignals = [...p1Signals, ...choppySignals].sort((a, b) =>
    a.decision - b.decision || Number(a.leg === "Choppy") - Number(b.leg === "Choppy"));
  const p1WithChoppy = replayBook({
    ...baselineArgs,
    signals: combinedSignals,
    planSignal: researchPlanner,
  });

  return {
    baseline,
    sizing,
    p1WithChoppy,
    choppySignals,
    choppyComparison: compareToBaseline(p1WithChoppy, baseline),
    metadata: {
      status: STATUS,
      contractDenominationsUsd: CONTRACT_DENOMINATIONS,
      choppy: {
        maxDailyStrengthExclusive: CHOP_MAX_STRENGTH,
        zThreshold: Z_THRESHOLD,
        window15m: WINDOW,
        stopAtr: STOP_ATR,
        riskFraction: RISK_FRACTION,
        minimumRR: 0.75,
        maximumHoldHours: MAX_HOLD_MS / 3600000,
      },
    },
  };
}

module.exports = {
  STATUS, CONTRACT_DENOMINATIONS, choppySetup, buildChoppySignals,
  planChoppy, researchPlanner, runP13P14,
};
