"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const meanDrift = require("../src/core/strategy-engine/ts/meanDriftR3");
const { strategyRegistry } = require("../src/core/strategy-engine");
const { isPortfolioStrategy, isRetiredStrategy } = require("../src/config/strategyKeyNormalizer");
const { validateMeanDriftRequest, PROFILE_ID, PROFILE_HISTORY_START, dateRange } = require("../src/modules/backtest/services/meanDriftBacktest");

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

test("Mean Drift R3 has one fixed BTCUSDT dry-run portfolio profile", () => {
  assert.equal(meanDrift.PROFILE.id, PROFILE_ID);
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
