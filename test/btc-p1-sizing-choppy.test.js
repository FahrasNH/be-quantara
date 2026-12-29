"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  COSTS, planP1, contractsForBalance, riskBtcPerContract, grossBtc, settlePerContract,
} = require("../src/core/strategy-engine/ts/btcP1");
const {
  STATUS, choppySetup, buildChoppySignals, planChoppy, researchPlanner,
} = require("../src/modules/research/services/btcP1Experiments");
const { replayBook, M5 } = require("../src/modules/research/services/btcP1Book");

const M15 = 15 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const start = Date.UTC(2025, 0, 1);
const candle = (i, overrides = {}) => ({
  timestamp: start + i * M5,
  open: 100100,
  high: 100200,
  low: 99999,
  close: 100000,
  volume: 10,
  ...overrides,
});

test("P1.3 scales integer contract sizing and reported per-contract risk by denomination", () => {
  const plan = planP1({
    decision: start, leg: "Swing", side: "LONG", close: 100000, atr: 1000,
    strength: 0.5, adx: 25, volumeRatio: 1.2,
  });
  const balance = 0.001;
  const budget = balance * plan.riskFraction;
  const units = [100, 10, 1].map(contractUsd => ({
    contractUsd,
    quantity: contractsForBalance(balance, plan, contractUsd),
    risk: riskBtcPerContract(plan, contractUsd),
  }));

  assert.deepEqual(units.map(row => row.quantity), [0, 1, 10]);
  for (const row of units) assert.ok(row.quantity * row.risk <= budget);
  assert.equal(riskBtcPerContract(plan, 10), plan.riskBtc / 10);
  assert.equal(riskBtcPerContract(plan, 1), plan.riskBtc / 100);
  assert.ok(Math.abs(grossBtc(plan, 110000, 10) * 10 - grossBtc(plan, 110000, 100)) < 1e-12);
  const settlement10 = settlePerContract(plan, plan.stop, "SL", COSTS.base, 10);
  const settlement100 = settlePerContract(plan, plan.stop, "SL", COSTS.base, 100);
  assert.ok(Math.abs(settlement10.fee * 10 - settlement100.fee) < 1e-12);

  const bars = [candle(0)];
  const book = replayBook({
    bars,
    signals: [{ decision: start, leg: "Swing", side: "LONG", close: 100000, atr: 1000, strength: 0.5, adx: 25, volumeRatio: 1.2 }],
    from: start,
    until: start + M5,
    initialBtc: balance,
    contractUsd: 10,
  });
  assert.equal(book.orders[0].state, "FILLED");
  assert.equal(book.orders[0].contractUsd, 10);
  assert.equal(book.orders[0].riskBtc, riskBtcPerContract(plan, 10));
  assert.equal(book.open.quantity, 1);
});

test("P1.4 mean-reversion setup requires choppy D-1, a closed reversal, a z-score and room to target", () => {
  const candles = Array.from({ length: 20 }, (_, i) => ({
    timestamp: start + i * M15,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
  }));
  candles[19] = {
    timestamp: start + 19 * M15,
    open: 94,
    high: 100,
    low: 93,
    close: 95,
  };
  const long = choppySetup(candles, 19, 1, 0.2);
  assert.equal(long.side, "LONG");
  assert.ok(long.zScore <= -1.8);
  assert.equal(choppySetup(candles, 19, 1, 0.5), null);
  assert.deepEqual(choppySetup(candles, 19, 1, 0.2), long);

  const gap = candles.map(bar => ({ ...bar }));
  gap[10].timestamp += 1;
  assert.equal(choppySetup(gap, 19, 1, 0.2), null);
  assert.equal(choppySetup(candles.map((bar, i) => i === 19 ? { ...bar, open: 96 } : bar), 19, 1, 0.2), null);
  assert.equal(planChoppy({ ...long, leg: "Choppy", status: "LIVE" }), null);
  const plan = planChoppy({ ...long, leg: "Choppy", status: STATUS, close: 95, atr: 1, mean: 100 });
  assert.equal(plan.leg, "Choppy");
  assert.equal(plan.maxHoldMs, DAY);
  assert.ok(plan.stop < plan.entry && plan.target > plan.entry);
});

test("P1.4 uses only a completed prior daily bar and marks the experiment research-only", () => {
  const dailyStart = start - 21 * DAY;
  const daily = Array.from({ length: 22 }, (_, i) => ({
    timestamp: dailyStart + i * DAY,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 1,
  }));
  const m15 = Array.from({ length: 20 }, (_, i) => ({
    timestamp: start + i * M15,
    open: 100000,
    high: 100100,
    low: 99900,
    close: 100000,
    volume: 10,
  }));
  m15[19] = { ...m15[19], open: 94000, high: 100000, low: 93000, close: 95000 };

  const before = buildChoppySignals({ m15, daily });
  assert.equal(before.length, 1);
  assert.equal(before[0].leg, "Choppy");
  assert.equal(before[0].status, STATUS);
  assert.equal(before[0].dayClosedAt, start);

  const withFutureTrend = daily.map(bar => ({ ...bar }));
  withFutureTrend[21].close = 1000;
  assert.deepEqual(buildChoppySignals({ m15, daily: withFutureTrend }), before);
});

test("P1 and Choppy candidates share one position slot and choppy positions time out", () => {
  const p1Signal = {
    decision: start,
    leg: "Swing",
    side: "LONG",
    close: 100000,
    atr: 1000,
    strength: 0.5,
    adx: 25,
    volumeRatio: 1.2,
  };
  const choppySignal = {
    decision: start,
    leg: "Choppy",
    side: "LONG",
    close: 100000,
    atr: 1000,
    mean: 102000,
    zScore: -2,
    dailyStrength: 0.2,
    status: STATUS,
  };
  const simultaneous = replayBook({
    bars: [candle(0)],
    signals: [p1Signal, choppySignal],
    from: start,
    until: start + M5,
    initialBtc: 0.1,
    planSignal: researchPlanner,
  });
  assert.deepEqual(simultaneous.orders.map(order => order.state), ["FILLED", "OCCUPIED"]);

  const signal = { ...choppySignal, decision: start, mean: 102000 };
  const bars = Array.from({ length: 289 }, (_, i) => candle(i));
  const timed = replayBook({
    bars,
    signals: [signal],
    from: start,
    until: start + bars.length * M5,
    initialBtc: 0.1,
    planSignal: researchPlanner,
  });
  assert.equal(timed.trades.length, 1);
  assert.equal(timed.trades[0].leg, "Choppy");
  assert.equal(timed.trades[0].reason, "TIME");
  assert.equal(timed.trades[0].closedAt, start + DAY);
});
