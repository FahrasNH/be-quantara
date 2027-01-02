"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const meanDrift = require("../src/core/strategy-engine/ts/meanDriftR3");
const activeMeanDrift = require("../src/core/strategy-engine/ts/meanDriftR5");
const { strategyRegistry } = require("../src/core/strategy-engine");
const { isPortfolioStrategy, isRetiredStrategy } = require("../src/config/strategyKeyNormalizer");
const {
  validateMeanDriftRequest,
  validateMeanDriftBars,
  MAX_MEAN_DRIFT_SYNTHETIC_GAP,
  PROFILE_ID,
  PROFILE_HISTORY_START,
  dateRange,
} = require("../src/modules/backtest/services/meanDriftBacktest");

function bars(from, until) {
  const output = [];
  for (let timestamp = from, i = 0; timestamp < until; timestamp += meanDrift.HOUR, i++) {
    const day = Math.floor(i / 24);
    const center = 10_000 + day * 7;
    const wave = Math.sin((i % 24) / 24 * Math.PI * 2) * 40;
    const open = center + wave;
    const close = center + Math.sin(((i + 1) % 24) / 24 * Math.PI * 2) * 40;
    output.push({
      timestamp,
      open,
      high: Math.max(open, close) + 20,
      low: Math.min(open, close) - 20,
      close,
      volume: 1,
      filled: false,
    });
  }
  return output;
}

test("Mean Drift R5 is the active fixed BTCUSDT dry-run portfolio profile", () => {
  assert.equal(activeMeanDrift.PROFILE.id, PROFILE_ID);
  assert.equal(activeMeanDrift.PROFILE.risk, 0.03);
  assert.equal(isPortfolioStrategy("MEAN_REVERSION"), true);
  assert.equal(isRetiredStrategy("SUPPLY_AND_DEMAND"), true);
  assert.equal(isRetiredStrategy("STATISTICAL_ARBITRAGE"), true);
  assert.equal(strategyRegistry.get("MEAN_REVERSION").config.dryRunOnly, true);
  assert.equal(validateMeanDriftRequest({ strategyKey: "MEAN_REVERSION", sym: "BTCUSDT", parameters: { profileId: PROFILE_ID } }), null);
  assert.match(validateMeanDriftRequest({ strategyKey: "MEAN_REVERSION", sym: "ETHUSDT" }), /BTCUSDT/);
  assert.match(validateMeanDriftRequest({ strategyKey: "MEAN_REVERSION", sym: "BTCUSDT", parameters: { profileId: "old" } }), /Profil/);
  assert.equal(dateRange({ periodId: "max" }).from, PROFILE_HISTORY_START);
  const simulatedPeriodFallback = dateRange({ periodId: "500" });
  const now = Date.now();
  assert.ok(simulatedPeriodFallback.from >= now - 91 * meanDrift.DAY);
  assert.ok(simulatedPeriodFallback.from <= now - 89 * meanDrift.DAY);
  assert.match(validateMeanDriftRequest({ strategyKey: "MEAN_REVERSION", sym: "BTCUSDT",
    parameters: { profileId: PROFILE_ID, riskPerTrade: 0.2 } }), /aturan tetap/);
});

test("R3 signal decisions reject incomplete context and honor pullback geometry", () => {
  const daily = { valid: true, average: 110, slow: 100, close: 114, priorMean: 109, priorAtr: 5, atr: 6 };
  const h4 = { valid: true, low: 108, high: 114, priorMean: 110, close: 111, priorAtr: 2 };
  assert.equal(meanDrift.decision(daily, h4).side, 1);
  assert.equal(meanDrift.decision({ ...daily, valid: false }, h4).side, 0);
  assert.equal(meanDrift.decision(daily, { ...h4, valid: false }).side, 0);
  assert.equal(meanDrift.decision(daily, { ...h4, low: 110.5 }).side, 0);
  assert.equal(meanDrift.decision({ ...daily, close: 104 }, h4).exitLong, "drift");
});

test("paper checkpoints continue the same hourly signal stream as a full run", () => {
  const from = Date.parse("2020-01-01T00:00:00.000Z");
  const split = from + 105 * meanDrift.DAY + 7 * meanDrift.HOUR;
  const until = from + 115 * meanDrift.DAY;
  const spotHours = bars(from, until);
  const full = meanDrift.simulateMeanDriftR3({ spotHours }, { from, until, capital: 1000, paper: true });
  const first = meanDrift.simulateMeanDriftR3({ spotHours: spotHours.filter(row => row.timestamp < split) }, {
    from, until: split, capital: 1000, paper: true,
  });
  const second = meanDrift.simulateMeanDriftR3({ spotHours }, {
    from: split, until, capital: 1000, paper: true, resume: first.checkpoint,
  });
  assert.deepEqual(second.checkpoint, full.checkpoint);
  assert.equal(second.balance, full.balance);
  assert.deepEqual(second.trades, full.trades);
});

test("Mean Drift repairs the bounded 128-hour historical gap for maximum history", () => {
  const expected = 30_000;
  const gapStart = 15_000;
  const gapLength = 128;
  const rows = [];
  for (let i = 0; i < expected; i++) {
    if (i >= gapStart && i < gapStart + gapLength) continue;
    rows.push({
      timestamp: i * meanDrift.HOUR,
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 1,
    });
  }

  const validated = validateMeanDriftBars(rows, 0, expected * meanDrift.HOUR, "Mean Drift test spot");
  assert.equal(validated.length, expected);
  assert.equal(validated.filter(row => row.filled).length, gapLength);
  assert.equal(validated[gapStart].timestamp, gapStart * meanDrift.HOUR);
  assert.equal(MAX_MEAN_DRIFT_SYNTHETIC_GAP, 168);
});

test("Mean Drift still rejects an unbounded historical data gap", () => {
  const expected = 50_000;
  const gapStart = 20_000;
  const gapLength = MAX_MEAN_DRIFT_SYNTHETIC_GAP + 1;
  const rows = [];
  for (let i = 0; i < expected; i++) {
    if (i >= gapStart && i < gapStart + gapLength) continue;
    rows.push({ timestamp: i * meanDrift.HOUR, open: 100, high: 101, low: 99, close: 100, volume: 1 });
  }
  assert.throws(
    () => validateMeanDriftBars(rows, 0, expected * meanDrift.HOUR, "Mean Drift test spot"),
    /168 candle berurutan/
  );
});

test("Mean Drift closes an open position at its stop when execution data is synthetic", () => {
  const seedStart = Date.parse("2020-01-01T00:00:00.000Z");
  const gapTime = seedStart + 105 * meanDrift.DAY;
  const seed = meanDrift.simulateMeanDriftR3({ spotHours: bars(seedStart, gapTime) }, {
    from: seedStart,
    until: gapTime,
    capital: 1000,
    paper: true,
  });
  const gapBar = {
    timestamp: gapTime,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 0,
    filled: true,
  };
  const nextBar = { ...gapBar, timestamp: gapTime + meanDrift.HOUR, volume: 1, filled: false };
  const resume = {
    ...seed.checkpoint,
    cash: 1000,
    position: {
      side: 1,
      qty: 1,
      entry: 100,
      stop: 90,
      fee: 0,
      entryTime: gapTime - meanDrift.HOUR,
      mean: 100,
      atr: 5,
      before: 1000,
      funding: 0,
      pending: "",
      entryFee: 0,
    },
  };

  const result = meanDrift.simulateMeanDriftR3({ spotHours: [gapBar, nextBar] }, {
    from: gapTime,
    until: gapTime + 2 * meanDrift.HOUR,
    capital: 1000,
    paper: true,
    allowEntry: false,
    resume,
  });
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].reason, "data-gap");
  assert.equal(result.trades[0].exit, 90 * (1 - meanDrift.PROFILE.exitSlip));
  assert.equal(result.trades[0].closedAt, gapTime);
  assert.equal(result.open, null);
});

test("synthetic hours do not contaminate Mean Drift indicators", () => {
  const from = Date.parse("2020-01-01T00:00:00.000Z");
  const until = from + 110 * meanDrift.DAY;
  const gapStart = from + 105 * meanDrift.DAY;
  const gapEnd = gapStart + meanDrift.DAY;
  const spotHours = bars(from, until).map(bar => bar.timestamp >= gapStart && bar.timestamp < gapEnd
    ? { ...bar, open: 100, high: 100, low: 100, close: 100, volume: 0, filled: true }
    : bar);
  const result = meanDrift.simulateMeanDriftR3({ spotHours }, {
    from,
    until,
    capital: 1000,
    paper: true,
    allowEntry: false,
  });

  assert.equal(result.checkpoint.signalState.dailyIndicators.slow.count, 109);
  assert.equal(result.checkpoint.signalState.fourHourIndicators.mean.count, 654);
});
