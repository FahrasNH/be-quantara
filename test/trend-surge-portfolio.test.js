"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { simulate, quantity, dailyContext, M5 } = require("../src/core/strategy-engine/ts/trendSurge");
const { runTrendSurgeJob, validateTrendRequest } = require("../src/modules/backtest/services/trendSurgeBacktest");
const { P1 } = require("../src/core/strategy-engine/ts/btcP1");

const DAY = 86400000;
const start = Date.UTC(2024, 0, 1);
const bar = (timestamp, open = 100, high = open + 1, low = open - 1, close = open) =>
  ({ timestamp, open, high, low, close, volume: 10 });
const day = { uptrend: true, high55: false, atr: 2, phase: "Bull" };
function run(bars, signals = [], daily = [day], opts = {}) {
  const days = new Map(daily.map((d, i) => [start + i * DAY, d]));
  return simulate({ bars, signals, days }, { from: start, until: bars.at(-1).timestamp + M5, ...opts });
}
const intraday = { decision: start + M5, leg: "Intraday", side: "LONG", close: 100,
  atr: 2, adx: 45, strength: 5, volumeRatio: 3, breakoutKey: "breakout" };

test("P4-55 rejects other pairs and incompatible overrides", () => {
  const base = { sym: "BTCUSDT", strategyKey: "TREND_SURGE" };
  assert.equal(validateTrendRequest(base), null);
  for (const opts of [{ sym: "ETHUSDT" }, { grokGate: true }, { entryTfOverride: "4h" }, { capital: -1 },
    { parameters: { activeTypes: ["Swing"] } }, { parameters: { tsActiveRacers: ["MARKET_STRUCTURE"] } },
    { parameters: { selectedComponents: ["TS_VP"] } }, { parameters: { tpMode: "partial" } }]) {
    assert.ok(validateTrendRequest({ ...base, ...opts }));
  }
});

test("daily trend is visible only after close and new high excludes today's wick", () => {
  const history = Array.from({ length: 200 }, (_, i) => bar(start + i * DAY));
  history.push(bar(start + 200 * DAY, 100, 150, 99, 103));
  const days = dailyContext(history);
  assert.equal(days.get(start + 200 * DAY).uptrend, false);
  assert.equal(days.get(start + 201 * DAY).uptrend, true);
  assert.equal(days.get(start + 201 * DAY).high55, true);
  history[180] = bar(start + 180 * DAY, 100, 105);
  assert.equal(dailyContext(history).get(start + 201 * DAY).high55, false);
  history[180] = bar(start + 180 * DAY);
  history[145] = bar(start + 145 * DAY, 100, 105);
  assert.equal(dailyContext(history).get(start + 201 * DAY).high55, false);
  history[145] = bar(start + 145 * DAY);
  history[144] = bar(start + 144 * DAY, 100, 105);
  assert.equal(dailyContext(history).get(start + 201 * DAY).high55, true);
});

test("spot stop locks entry until a 55-day breakout or a fresh trend", () => {
  const bars = [bar(start, 100, 101, 93), bar(start + DAY), bar(start + 2 * DAY)];
  for (const contexts of [[day, day, { ...day, high55: true }], [day, { ...day, uptrend: false }, day]]) {
    const result = run(bars, [], contexts);
    assert.equal(result.trades.length, 1);
    assert.equal(result.trades[0].why, "SL");
    assert.equal(result.trades[0].leg, "Spot");
    assert.equal(result.open.entryTime, start + 2 * DAY);
  }
  assert.equal(run(bars, [], [day, day, day]).open, null);
});

test("single capital pool releases spot on order submission even without a fill, limit expires after 12 bars", () => {
  const bars = [bar(start), bar(start + M5, 103)];
  const result = run(bars, [intraday]);
  assert.equal(result.trades[0].why, "P1");
  assert.equal(result.open, null);
  assert.equal(result.pending.entry, 99);
  assert.equal(result.pending.expires, intraday.decision + 36 * M5);
  const end = run([...bars, bar(result.pending.expires)], [intraday]);
  assert.equal(end.open, null);
  assert.equal(end.pending, null);
});

test("Swing uses the transition regime, shares the same slot and exits at 8%", () => {
  const swing = { ...intraday, leg: "Swing", atr: 1.2, breakoutKey: "swing",
    strength: (P1.regimeMinStrength + P1.regimeMaxStrengthExclusive) / 2 };
  const bars = [bar(start), bar(start + M5), bar(start + 2 * M5, 102, 109, 101)];
  const result = run(bars, [swing, intraday], [day], { enableSlippage: false });
  assert.deepEqual(result.trades.map(t => [t.leg, t.why]), [["Spot", "P1"], ["Swing", "TP"]]);
  const trade = result.trades[1];
  assert.equal(trade.entry, 100);
  assert.equal(trade.stop, 97);
  assert.equal(trade.exit, 108);
  assert.equal(trade.instrument, "spot");
  assert.equal(result.pending, null);
  assert.equal(run(bars, [{ ...swing, strength: P1.regimeMaxStrengthExclusive }]).open.leg, "Spot");
});

test("limit TP waits for next 15m bucket, ambiguous SL/TP resolves to SL, short pays funding", () => {
  const quiet = [{ ...day, uptrend: false }];
  const long = [bar(start), bar(start + M5, 100, 111, 99)];
  assert.equal(run(long, [intraday], quiet).open.leg, "Intraday");
  const both = run([...long, bar(start + 3 * M5, 99, 111, 91)], [intraday], quiet);
  assert.equal(both.trades[0].why, "SL");
  assert.equal(both.trades[0].fund, 0);
  const short = run([bar(start), bar(start + M5, 100, 102), bar(start + 3 * M5, 101, 101, 88)],
    [{ ...intraday, side: "SHORT" }], quiet).trades[0];
  assert.equal(short.instrument, "linear_perpetual");
  assert.equal(short.why, "TP");
  assert.ok(short.fund > 0);
  assert.equal(short.pnl, short.gross - short.fees - short.fund);
});

test("drawdown reduces quantity, honors minimums and a gap can permanently halt the portfolio", () => {
  const rounded = quantity(1000, 1000, 100, 95, true, true);
  assert.ok(rounded <= 4 && rounded >= 4 - 0.00001);
  assert.ok(quantity(800, 1000, 100, 95, true, true) < 3.2);
  assert.equal(quantity(730, 1000, 100, 95, true, true), 0);
  assert.equal(quantity(10, 10, 100, 95, true, true), 0);
  const result = run([bar(start), bar(start + M5, 20), bar(start + DAY)], [], [day, { ...day, high55: true }]);
  assert.equal(result.halt, true);
  assert.equal(result.open, null);
  assert.ok(result.dd > 0.30);
});

