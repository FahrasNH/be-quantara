"use strict";

const FeatureEngineer = require("../../ml/domain/FeatureEngineer");
const WinPredictor = require("../../ml/domain/WinPredictor");
const { trendFollowingFeatures } = require("../../ml/domain/trendFollowingFeatures");
const { planP1, CONTROL, COSTS } = require("../../../core/strategy-engine/ts/btcP1");
const { buildSignals, DAY } = require("./btcP1Signals");
const { replayBook } = require("./btcP1Book");

const fe = new FeatureEngineer();
function preTradeVector(signal) {
  const plan = planP1(signal);
  if (!plan) return null;
  const { entry, plannedRR, side, limit } = plan;
  const snapshot = trendFollowingFeatures({
    entryPrice: entry, atr: signal.atr, adxValue: signal.adx, rsi: signal.rsi,
    volumeRatio: signal.volumeRatio, side, plannedRR,
    dailyRegime: limit ? "STRONG_TREND" : "TRANSITION",
  });
  if (snapshot.missing.length) return null;
  return fe.buildFeatureVector({
    ...snapshot, pairTier: "LIQUID", leverage: 1, capturedAt: new Date(signal.decision).toISOString(),
  }, { side, strategyKey: "TREND_FOLLOWING" });
}

// Train a new, in-memory model per year. Never load or replace the deployed
// predictor. All training labels are from the unrestricted TP8 book.
async function yearlyScores(signals, history, from, until) {
  const features = new Map(signals.filter(s => !s.unavailable).map(s => [s.decision, preTradeVector(s)]));
  const scores = new Map(), folds = [];
  const first = new Date(from).getUTCFullYear();
  for (let year = first; year <= new Date(until - 1).getUTCFullYear(); year++) {
    const start = Date.UTC(year, 0, 1);
    const end = Date.UTC(year + 1, 0, 1);
    const training = history.filter(t => t.closedAt < start - DAY && features.get(t.decision));
    const samples = training.map(t => ({ features: features.get(t.decision), label: Number(t.pnlBtc > 0) }));
    const ready = samples.length >= 20 && new Set(samples.map(s => s.label)).size === 2;
    const model = new WinPredictor();
    if (ready) await model.train(samples, [], {
      nEstimators: 40, learningRate: 0.1, minSamplesLeaf: 8,
      maxFeatures: FeatureEngineer.VECTOR_DIM, subsample: 1,
    });
    const trainSize = training.length;
    const prior = trainSize ? samples.reduce((s, x) => s + x.label, 0) / trainSize : null;
    folds.push({ year, trainSize, prior, ready, lastClose: training.at(-1)?.closedAt ?? null });
    for (const [time, vector] of features) {
      if (time >= from && time >= start && time < end && time < until) {
        scores.set(time, { trainSize, prior, pWin: ready && vector ? model.predict(vector).pWin : null });
      }
    }
  }
  return { scores, folds };
}

function compareBooks(core, filtered, scores) {
  const original = new Set(core.trades.map(t => t.decision));
  const missed = core.trades.filter(t => t.wouldSkip && t.pnlBtc > 0);
  const avoided = core.trades.filter(t => t.wouldSkip && t.pnlBtc < 0);
  const sumR = trades => trades.reduce((s, t) => s + t.realizedR, 0);
  const scored = core.trades.filter(t => t.pWin != null);
  const brier = field => scored.length ? scored.reduce((total, t) =>
    total + (scores.get(t.decision)[field] - Number(t.pnlBtc > 0)) ** 2, 0) / scored.length : null;
  return {
    scored: scored.length, priorBrier: brier("prior"), modelBrier: brier("pWin"),
    missedWinners: missed.length, avoidedLosses: avoided.length, missedR: sumR(missed), savedR: -sumR(avoided),
    replacementTrades: filtered.trades.filter(t => !original.has(t.decision)).length,
    deltaBtc: filtered.summary.equityBtc - core.summary.equityBtc,
    deltaReturn: filtered.summary.returnBtc - core.summary.returnBtc,
  };
}

async function evaluateP1({ m15, h4, daily, bars, from, until, initialBtc, stress = false }) {
  const signals = buildSignals({ m15, h4, daily });
  const input = { bars, signals, from, until, initialBtc };
  const history = replayBook({ ...input, from: bars[0].timestamp, labelOnly: true });
  const { scores, folds } = await yearlyScores(signals, history.trades, from, until);
  const costs = stress ? COSTS.stress : COSTS.base;
  const control = replayBook({ ...input, costs, swing: CONTROL });
  const core = replayBook({ ...input, costs, scores });
  const filtered = replayBook({ ...input, costs, scores, simulateFilter: true });
  return { control, core, filtered, folds, comparison: compareBooks(core, filtered, scores) };
}

module.exports = { evaluateP1, yearlyScores, preTradeVector, compareBooks };
