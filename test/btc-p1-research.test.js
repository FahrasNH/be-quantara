"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { P1, CONTROL, M15, COSTS, planP1, contractsForBalance, grossBtc, shadowDecision } =
  require("../src/core/strategy-engine/ts/btcP1");
const { completeWeeks, DAY } = require("../src/modules/research/services/btcP1Signals");
const { replayBook, M5 } = require("../src/modules/research/services/btcP1Book");
const { yearlyScores, preTradeVector, compareBooks } = require("../src/modules/research/services/btcP1Shadow");
const { csvRowToEntryContext } = require("../scripts/ml/bootstrap-from-walkforward-csv");
const FeatureEngineer = require("../src/modules/ml/domain/FeatureEngineer");
const WinPredictor = require("../src/modules/ml/domain/WinPredictor");

const start = Date.UTC(2024, 0, 1);
const signal = (overrides = {}) => ({
  decision: start, leg: "Intraday", side: "LONG", close: 101000, atr: 2000,
  strength: 0.8, adx: 35, volumeRatio: 1.2, rsi: 61, ...overrides,
});
const swing = (overrides = {}) => signal({ leg: "Swing", strength: 0.5, adx: 25, close: 100000, atr: 1000, ...overrides });
const candle = (i, overrides = {}) => ({
  timestamp: start + M5 * i, open: 100100, low: 99999, high: 100200, close: 100000, volume: 12, ...overrides,
});
const replay = (signals, bars, options = {}) => replayBook({
  bars, signals, initialBtc: 0.1, from: start, until: start + bars.length * M5, ...options,
});
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, [a, b].join(" vs "));

test("P1 applies the two regimes, HTF floors, bounded stops and one transition multiplier", () => {
  const i = planP1(signal());
  assert.equal(i.entry, 100000);
  assert.equal(i.stop, 95000);
  near(i.target, 110000);
  assert.equal(i.riskFraction, 0.0035);
  const s = planP1(swing());
  assert.equal(s.profileId, P1.profileId);
  assert.equal(s.stop, 97500);
  near(s.target, 108000);
  near(s.riskFraction, 0.002625);
  near(planP1(swing(), CONTROL).target, 105000);
  const short = planP1(swing({ side: "SHORT", atr: 3500 }));
  assert.equal(short.stop, 105000);
  near(short.target, 92000);
  for (const bad of [signal({ strength: 0.79 }), signal({ adx: 34.99 }), swing({ strength: 0.8 }),
    swing({ adx: 24.9 }), swing({ atr: 799 }), signal({ atr: -1 }), signal({ volumeRatio: 0.99 }),
    signal({ side: "OTHER" }), signal({ close: Infinity }), signal({ leg: "Scalping" })]) assert.equal(planP1(bad), null);
});

test("inverse position sizing floors contracts and emits no sub-minimum order", () => {
  const plan = planP1(signal());
  near(grossBtc(plan, plan.stop), -plan.riskBtc);
  near(grossBtc(plan, 110000), 100 * (1 / 100000 - 1 / 110000));
  assert.equal(contractsForBalance(0.1, plan), 6);
  assert.equal(contractsForBalance(0.001, plan), 0);
  assert.equal(contractsForBalance(NaN, plan), 0);
  const book = replay([signal()], [candle(0)], { initialBtc: 0.001 });
  assert.equal(book.orders[0].state, "BELOW_MINIMUM");
  assert.equal(book.summary.n, 0);
});

test("net breakeven differs by side, no invented probabilities during cold start", () => {
  const a = planP1(signal());
  const b = planP1(signal({ side: "SHORT" }));
  near(shadowDecision(a, 0.4).breakEven, 0.3726744740150937);
  near(shadowDecision(b, 0.4).breakEven, 0.30543638009503776);
  assert.equal(shadowDecision(a, 0.4).wouldSkip, false);
  assert.equal(shadowDecision(a, 0.2).wouldSkip, true);
  assert.equal(shadowDecision(a, null).evR, null);
  assert.equal(shadowDecision(a, NaN).wouldSkip, false);
});

test("stop wins same candle and a retest cannot take profit inside its fill bar", () => {
  let b = replay([signal()], [candle(0, { high: 115000 }), candle(1), candle(2), candle(3, { high: 111000 })]);
  assert.equal(b.trades[0].closedAt, start + 4 * M5);
  assert.equal(b.trades[0].reason, "TP");
  near(b.trades[0].feesBtc, 6 * 100 * 0.0002 * (1 / 100000 + 1 / 110000));
  b = replay([signal()], [candle(0, { high: 120000, low: 90000 })]);
  assert.equal(b.trades[0].reason, "SL");
  assert.ok(b.trades[0].realizedR < -1);
  const a = replay([swing()], [candle(0, { high: 110000, low: 96500 })]);
  assert.equal(a.trades[0].reason, "SL");
});

test("pending expiry, simultaneous fill priority, open marks and adverse funding", () => {
  const wait = Array.from({ length: 37 }, (_, i) => candle(i, { low: 100001, close: 100100 }));
  wait[36] = candle(36);
  assert.equal(replay([signal()], wait).orders[0].state, "EXPIRED");
  const bars = [wait[0], wait[1], wait[2], candle(3)];
  const b = replay([signal(), swing({ decision: start + M15 })], bars);
  assert.equal(b.orders[0].state, "CANCELLED");
  assert.equal(b.open.plan.leg, "Swing");
  assert.equal(b.trades.length, 0);
  assert.ok(b.summary.equityBtc < b.summary.initialBtc);
  const fundingBars = Array.from({ length: 97 }, (_, i) => candle(i));
  const stressed = replay([swing()], fundingBars, { costs: COSTS.stress });
  near(stressed.open.fundingBtc, stressed.open.quantity * 100 * 0.0001 / 100000);
  near(stressed.open.plan.entry, fundingBars[0].open * 1.0002);
});

test("shadow never blocks core, comparison replays the released slot", () => {
  const scores = new Map([[start, { pWin: 0.01, prior: 0.5 }]]);
  const signals = [swing(), signal({ decision: start + M15 })];
  const bars = Array.from({ length: 7 }, (_, i) => candle(i));
  bars[6].high = 111000;
  const core = replay(signals, bars, { scores });
  const other = replay(signals, bars, { scores, simulateFilter: true });
  assert.equal(core.trades[0].leg, "Swing");
  assert.equal(core.orders[1].state, "OCCUPIED");
  assert.equal(other.orders[0].state, "SHADOW_SKIP");
  assert.equal(other.trades[0].leg, "Intraday");
  const compare = compareBooks(core, other, scores);
  assert.equal(compare.missedWinners, 1);
  assert.equal(compare.replacementTrades, 1);
});

test("occupied books can still use a fresh breakout after exit, but a flat book consumes it once", () => {
  const bars = Array.from({ length: 11 }, (_, i) => candle(i));
  bars[4].high = 109000;
  const breakoutKey = "Intraday:LONG:42";
  const events = [1, 2, 3].map(i => signal({ decision: start + i * M15, breakoutKey }));
  const b = replay([swing(), ...events], bars);
  assert.deepEqual(b.orders.map(o => o.state), ["FILLED", "OCCUPIED", "FILLED"]);
  assert.equal(b.open.order.decision, start + 2 * M15);
  const flat = replay(events, bars);
  assert.equal(flat.orders.length, 1);
  const rejected = replay([{ ...events[0], unavailable: true }, ...events.slice(1)], bars);
  assert.equal(rejected.orders.length, 0);
});

test("calendar aggregation excludes incomplete weeks", () => {
  const days = Array.from({ length: 14 }, (_, i) => candle(0, { timestamp: start + i * DAY }));
  assert.equal(completeWeeks(days).length, 2);
  assert.equal(completeWeeks(days.slice(1, 13)).length, 0);
  assert.equal(completeWeeks(days.filter((_, i) => i !== 2)).length, 1);
});

test("walk-forward snapshots preserve ADX, planned RR, RSI, volume, price and separate missing data", () => {
  const row = {
    Strategy: "TREND_FOLLOWING", Side: "LONG", "Trade Type": "Intraday", "Entry Price": "100000",
    "Decision Time": new Date(start).toISOString(), "HTF ADX": "35", "Entry RSI": "61", "Volume Ratio": "1.2",
    "Daily Regime": "STRONG_TREND", ATR: "2000", "Planned R:R": "2", "Actual R:R": "-1.02",
  };
  const ctx = csvRowToEntryContext(row);
  assert.deepEqual(ctx.missing, []);
  const vector = new FeatureEngineer().buildFeatureVector(ctx, { side: row.Side, strategyKey: row.Strategy });
  const v = preTradeVector(signal());
  assert.deepEqual(vector, v);
  assert.equal(vector[19], Math.fround(0.35));
  assert.equal(vector[20], Math.fround(0.2));
  assert.equal(vector[22], Math.fround(0.61));
  assert.equal(vector[42], Math.fround(0.4));
  const missing = csvRowToEntryContext({ ...row, "HTF ADX": "", "Entry RSI": "", "Planned R:R": "" });
  assert.deepEqual(missing.missing, ["adxValue", "rsi", "plannedRR"]);
  assert.equal(missing.plannedRR, null);
  assert.equal(preTradeVector(signal({ rsi: null })), null);
});

test("annual shadow model only learns closed examples beyond the embargo", async () => {
  const examples = Array.from({ length: 24 }, (_, i) => signal({ decision: start - (30 - i) * DAY, adx: 35 + i }));
  const history = examples.map((s, i) => ({ decision: s.decision, closedAt: s.decision + M5, pnlBtc: i % 2 ? 1 : -1 }));
  history[0].closedAt = start - DAY;
  history[1].closedAt = start + M5;
  const run = () => yearlyScores([...examples, signal()], history, start, start + DAY);
  const a = await run();
  history[0].pnlBtc *= -1;
  history[1].pnlBtc *= -1;
  const b = await run();
  assert.equal(a.folds[0].trainSize, 22);
  assert.deepEqual(a, b);
  assert.ok(a.scores.get(start).pWin > 0);
});

test("unresolved trades and insufficient folds do not enter walk-forward means", async () => {
  const rows = Array.from({ length: 17 }, (_, i) => ({
    features: new Float32Array(60), label: i % 2, timestamp: start + i * DAY,
    closedAt: i === 0 ? start + 13 * DAY : start + i * DAY + M5,
  }));
  const { validSplits, splits, avgAuc } = await new WinPredictor().walkForwardValidate(rows, { trainDays: 12, testDays: 5, splits: 2 });
  assert.equal(validSplits, 1);
  assert.equal(splits[0].trainSize, 11);
  assert.equal(splits[1].skipped, true);
  assert.equal(avgAuc, 0.5);
});
