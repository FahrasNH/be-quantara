"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  KEY,
  PROFILE_ID,
  validateResearchRequest,
  wilderAtr,
  buildEntrySignals,
} = require("../src/modules/backtest/services/adaptiveFusionBosDisplacementBacktest");
const { strategyRegistry } = require("../src/core/strategy-engine");
const { TIER_COMPONENT_MAP } = require("../src/config/strategies");
const { STRATEGIES } = require("../src/config/strategyDefaults");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test("Adaptive Fusion validates its fixed BTC-only profile and rejects manual gates/parameters", () => {
  assert.equal(validateResearchRequest({ strategyKey: "OTHER" }), null);
  assert.equal(validateResearchRequest({ strategyKey: KEY, sym: "BTCUSDT", capital: 1000, parameters: { profileId: PROFILE_ID } }), null);
  assert.match(validateResearchRequest({ strategyKey: KEY, sym: "ETHUSDT", capital: 1000 }), /BTCUSDT/);
  assert.match(validateResearchRequest({ strategyKey: KEY, sym: "BTCUSDT", capital: 1000, parameters: { tpMultiplier: 2 } }), /aturan tetap/);
  assert.match(validateResearchRequest({ strategyKey: KEY, sym: "BTCUSDT", capital: 1000, grokGate: true }), /aturan tetap/);
});

test("Adaptive Fusion is the single Foundry strategy and is available through the portfolio registry", () => {
  assert.ok(strategyRegistry.get(KEY));
  assert.deepEqual(TIER_COMPONENT_MAP.FOUNDRY.active, [KEY]);
  assert.equal(STRATEGIES[KEY].profileId, PROFILE_ID);
  assert.equal(strategyRegistry.get(KEY).config.dryRunOnly, true);
  const activeValues = strategyRegistry.getUIChoices().map(choice => choice.value);
  assert.ok(activeValues.includes(KEY));
  assert.ok(!activeValues.some(k => ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"].includes(k)));
  assert.deepEqual(TIER_COMPONENT_MAP.FOUNDRY.active.filter(k => ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"].includes(k)), []);
});

test("Wilder ATR uses completed bars and prior ATR for displacement confirmation", () => {
  const bars = [
    { open: 10, high: 12, low: 10, close: 11 },
    { open: 11, high: 14, low: 11, close: 13 },
    { open: 13, high: 14, low: 9, close: 10 },
  ];
  const atr = wilderAtr(bars, 2);
  assert.equal(atr[0], null);
  assert.equal(atr[1], 2.5);
  assert.equal(atr[2], 3.75);
});

test("daily EMA bias plus a two-bar BOS/displacement creates a next-hour signal", () => {
  const daily = Array.from({ length: 110 }, (_, i) => {
    const close = 100 + i;
    return { timestamp: i * DAY, open: close - 0.5, high: close + 2, low: close - 2, close, volume: 100 };
  });
  const fourHours = Array.from({ length: 640 }, (_, i) => ({
    timestamp: i * 4 * HOUR,
    open: 100,
    high: 101,
    low: 99,
    close: 100,
    volume: 100,
  }));
  fourHours[630] = { timestamp: 630 * 4 * HOUR, open: 100, high: 103, low: 99.5, close: 102, volume: 100 };
  const dailyClose = daily.map(row => row.close);
  const dailyFast = (() => {
    const out = Array(dailyClose.length).fill(null);
    let value = dailyClose.slice(0, 20).reduce((sum, v) => sum + v, 0) / 20;
    out[19] = value;
    const alpha = 2 / 21;
    for (let i = 20; i < dailyClose.length; i++) out[i] = value = dailyClose[i] * alpha + value * (1 - alpha);
    return out;
  })();
  const dailySlow = (() => {
    const out = Array(dailyClose.length).fill(null);
    let value = dailyClose.slice(0, 100).reduce((sum, v) => sum + v, 0) / 100;
    out[99] = value;
    const alpha = 2 / 101;
    for (let i = 100; i < dailyClose.length; i++) out[i] = value = dailyClose[i] * alpha + value * (1 - alpha);
    return out;
  })();
  const atr = wilderAtr(fourHours, 14);
  const from = 100 * DAY;
  const until = 109 * DAY;
  const signals = buildEntrySignals({ daily, fourHours, atr, dailyFast, dailySlow, from, until });
  const entryTime = 631 * 4 * HOUR;
  assert.equal(signals.get(entryTime)?.[0]?.direction, "LONG");
  assert.equal(signals.get(entryTime)?.[0]?.signalTime, entryTime);
});
