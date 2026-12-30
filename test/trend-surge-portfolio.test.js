"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { simulate, quantity, dailyContext, M5 } = require("../src/core/strategy-engine/ts/trendSurge");
const { strategyRegistry } = require("../src/core/strategy-engine");
const { getStrategyCatalog } = require("../src/config/strategies");
const { getStrategy } = require("../src/config/strategyDefaults");
const { resolveRuntimeStrategyKey, resolveDryRunStrategies } = require("../src/config/dryRunNewsStrategy");
const { runTrendSurgeJob, validateTrendRequest } = require("../src/modules/backtest/services/trendSurgeBacktest");

const { savedTrendOnly } = require("../src/config/strategyKeyNormalizer");
const { P1 } = require("../src/core/strategy-engine/ts/btcP1");
const { resolveEntryReasons } = require("../src/shared/csv/strategyReasonFormatters");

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

test("FORGE has exactly one standalone engine and archived keys never route to another strategy", () => {
  const c = getStrategyCatalog();
  assert.equal(c.engines.length, 4);
  assert.deepEqual(c.umbrellas.find(x => x.tier === "FORGE").components, ["TREND_SURGE"]);
  assert.equal(strategyRegistry.getInfo("TS").version, "P4-55");
  assert.equal(getStrategy("TREND_SURGE").profileId, "P4-55");
  for (const key of ["TREND_FOLLOWING", "MARKET_STRUCTURE", "AUCTION_MARKET_THEORY", "TF", "TM",
    "TS_TF", "TS_MS", "TS_VP", "AMT", "DOW_THEORY", "VOLUME_PROFILE", "DAY_TRADING"]) {
    assert.equal(strategyRegistry.get(key), null);
    assert.equal(getStrategy(key), null);
    assert.match(validateTrendRequest({ strategyKey: key }), /dihapus/);
    for (const dry of [true, false]) {
      assert.throws(() => resolveRuntimeStrategyKey(key, dry), { code: "STRATEGY_RETIRED" });
      assert.throws(() => resolveDryRunStrategies([key], dry), { code: "STRATEGY_RETIRED" });
    }
  }
  for (const dry of [true, false]) {
    assert.throws(() => resolveRuntimeStrategyKey("TREND_SURGE", dry), { code: "STRATEGY_BACKTEST_ONLY" });
  }
});

test("retired-only bot configurations cannot resume as another strategy", () => {
  assert.equal(savedTrendOnly({ strategyKey: "TF" }), true);
  assert.equal(savedTrendOnly({ strategyGroup: [], strategyKey: "TS" }), true);
  assert.equal(savedTrendOnly({ strategyGroup: ["TS_MS", "TS_VP", "TREND_FOLLOWING"] }), true);
  assert.equal(savedTrendOnly({ strategyGroup: ["MARKET_STRUCTURE", "WYCKOFF"] }), false);
  assert.equal(savedTrendOnly({ strategyKey: "SMART_MONEY_CONCEPTS" }), false);
  assert.equal(savedTrendOnly({}), false);
  assert.equal(resolveEntryReasons("TREND_SURGE", {}), "Trend Surge · P4-55");
});

test("custom walk-forward ranges cannot resurrect a retired engine or tune P4-55", async () => {
  const optimizer = require("../src/core/research-engine/WalkForwardOptimizer");
  const custom = { searchSpace: { adxMinStrength: { min: 20, max: 25, step: 5 } } };
  for (const key of ["TREND_FOLLOWING", "TS_MS", "AUCTION_MARKET_THEORY", "TREND_SURGE"]) {
    await assert.rejects(optimizer.optimize(key, "BTCUSDT", custom), {
      code: key === "TREND_SURGE" ? "STRATEGY_BACKTEST_ONLY" : "STRATEGY_RETIRED",
    });
  }
});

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

test("real job keeps open equity and returns a single P4-55 result without looking ahead", async () => {
  const source = {
    exchange: "binance",
    async read(symbol, tf, since, end) {
      assert.equal(symbol, "BTC/USDT");
      const step = { "1d": DAY, "4h": 48 * M5, "15m": 3 * M5, "5m": M5 }[tf];
      const out = [];
      for (let t = since; t <= end; t += step) {
        const price = 100 + (t - start) / DAY / 100;
        out.push(bar(t, price));
      }
      return out;
    },
  };
  let done;
  const job = { progress() {}, done(r) { done = r; }, abortController: new AbortController() };
  const opts = { sym: "BTCUSDT", strategyKey: "TREND_SURGE", periodId: "custom",
    customStart: "2024-01-01", customEnd: "2024-01-01", capital: 1000 };
  await runTrendSurgeJob(job, null, opts, source);
  assert.equal(done.strategyKey, "TREND_SURGE");
  assert.equal(done.entryBars, 288);
  assert.equal(done.trades.length, 0);
  assert.equal(done.openPosition.leg, "Spot");
  assert.notEqual(done.stats.finalCapital, "1000.00");
  assert.equal(done.stats.finalCapital, done.equity.at(-1).value.toFixed(2));
  assert.equal(done.stats.realizedCapital, "1000.00");
  assert.deepEqual(JSON.parse(JSON.stringify(done)).openPosition.target, null);
  job.abortController.abort();
  await assert.rejects(runTrendSurgeJob(job, null, opts, source), { code: "CANCELLED" });
});
