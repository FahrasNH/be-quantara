"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const AdaptiveStrategyEngine = require("../src/modules/trading/application/AdaptiveStrategyEngine");
const { strategyRegistry } = require("../src/core/strategy-engine");
const { getStrategy } = require("../src/config/strategyDefaults");
const { resolveRuntimeStrategyKey, resolveDryRunStrategies } = require("../src/config/dryRunNewsStrategy");
const { strategyProblem } = require("../src/shared/middleware/strategyGuard");
const { M5 } = require("../src/core/strategy-engine/ts/trendSurge");
const { DAY, HOUR } = require("../src/core/strategy-engine/ts/breakoutStorm");
const { runBacktestJob } = require("../src/modules/backtest/services/runBacktestJob");

const start = Date.UTC(2026, 0, 1);
const profiles = [["TREND_SURGE", "P4-55", M5], ["BREAKOUT_STORM", "BS-R3-A", HOUR]];
const retired = ["TREND_FOLLOWING", "MARKET_STRUCTURE", "AUCTION_MARKET_THEORY",
  "BREAKOUT_RETEST", "ICT_STYLE_TRADING", "LIQUIDATION_SQUEEZE",
  "TS_TF", "TS_MS", "TS_VP", "BS_BR", "BS_ICT", "BS_LS", "TM", "BR", "Dow Theory"];

test("retired keys cannot fall back to another engine or resume a saved backtest", async () => {
  for (const key of retired) {
    for (const dry of [true, false]) {
      assert.equal(strategyProblem(key, dry, "BTCUSDT").code, "STRATEGY_RETIRED");
      assert.throws(() => resolveRuntimeStrategyKey(key, dry), /dihapus/);
    }
    assert.equal(getStrategy(key), null, key);
    assert.ok(!strategyRegistry.get(key));
    assert.deepEqual(resolveDryRunStrategies([key], true, "BTCUSDT"), []);
  }
  const opts = { strategyKey: "SMART_MONEY_CONCEPTS", sym: "BTCUSDT", parameters: { selectedComponents: ["BS_BR"] } };
  await assert.rejects(runBacktestJob({}, "tester", opts), /dihapus/);
});

test("dry-run resolver never restores a global pool when no tier strategies are supplied", () => {
  assert.deepEqual(resolveDryRunStrategies([], true, "BTCUSDT"), []);
  assert.deepEqual(resolveDryRunStrategies([], true, "ETHUSDT"), []);
});

test("dry-run resolver keeps supplied tier strategies and removes BTC portfolios on other pairs", () => {
  const tierPool = ["SMART_MONEY_CONCEPTS", "TREND_SURGE", "MEAN_REVERSION", "BREAKOUT_STORM"];
  const all = resolveDryRunStrategies(tierPool, true, "BTCUSDT");
  assert.equal(new Set(all).size, 4);
  assert.deepEqual(resolveDryRunStrategies(tierPool, true, "ETHUSDT"),
    all.filter(key => !profiles.some(([k]) => key === k)));
  for (const key of ["TREND_SURGE", "TS", "BREAKOUT_STORM", "BS"]) {
    assert.throws(() => new AdaptiveStrategyEngine({ strategyKey: key, symbol: "ETHUSDT", dryRun: true }), /BTCUSDT/);
    assert.throws(() => new AdaptiveStrategyEngine({ strategyKey: key, symbol: "BTCUSDT", dryRun: false }), /dry-run/);
  }
});

const bar = (timestamp, price) => ({ timestamp, open: price, high: price + 1, low: price - 1,
  close: price, volume: 100 });
function fixture(bear = false) {
  const daily = Array.from({ length: 400 }, (_, i) => bar(start + (i - 400) * DAY, bear ? 900 - i : 100 + i));
  const price = bear ? 490 : 510;
  daily[399] = { ...bar(start - DAY, price), volume: 200 };
  const past = step => Array.from({ length: 150 }, (_, i) => bar(start + (i - 150) * step, price));
  return async (config, from, until) => {
    const step = config.strategyKey === "TREND_SURGE" ? M5 : HOUR;
    const bars = Array.from({ length: (until - from) / step }, (_, i) => {
      const row = bar(from + i * step, price);
      if (row.timestamp === start + step) row[bear ? "high" : "low"] = bear ? 580 : 420;
      return row;
    });
    if (step === M5) return { daily, bars, h4: past(4 * HOUR), m15: past(3 * M5) };
    return { daily, spotHours: bars, perpHours: bars, funding: bear ? [
      { timestamp: start + HOUR, fundingRate: 0.001, markPrice: price },
    ] : [] };
  };
}

function memoryStore() {
  return {
    snapshot: null, closed: [], writes: 0,
    async load() { return structuredClone(this.snapshot); },
    async save(config, session, prior, next, trades) {
      assert.ok(config.dryRun);
      assert.equal(prior?.cursor, this.snapshot?.cursor);
      this.closed.push(...trades);
      this.writes++;
      this.snapshot = JSON.parse(JSON.stringify({ ...next, tradeId: next.position ? 42 : null }));
      return this.snapshot;
    },
  };
}

async function create(key, store, now = start, load = fixture()) {
  const engine = new AdaptiveStrategyEngine({ strategyKey: key, capital: 1000, exchangeType: "binance",
    dryRun: true, symbol: "BTCUSDT", userId: "tester", botId: "one" });
  assert.equal(engine.client, null);
  engine._log = () => {};
  Object.assign(engine.portfolio, { store, load });
  await engine.portfolio.start(now);
  engine.sessionId = 1;
  engine.state.running = true;
  return engine;
}

for (const [key, id, step] of profiles) {
  test(id + " processes only closed bars and restores a position exactly once after restart", async () => {
    const store = memoryStore();
    const bot = await create(key, store);
    assert.equal(bot.config.profileId, id);
    await bot.portfolio.tick(start + step - 1);
    assert.equal(store.writes, 0);
    await bot.portfolio.tick(start + step);
    assert.equal(bot.state.openPositions[0].side, "LONG");
    assert.equal(store.closed.length, 0);
    await bot.portfolio.tick(start + step);
    assert.equal(store.writes, 1);
    const restart = await create(key, store, start + 2 * step);
    assert.equal(restart.state.openPositions[0].dbId, 42);
    await restart.portfolio.tick(start + 2 * step);
    assert.equal(restart.state.openPositions.length, 0);
    assert.equal(store.closed.length, 1);
    const [trade] = store.closed;
    assert.equal(trade.reason, step === M5 ? "SL" : "atr_stop");
    assert.ok(trade.fee > 0 && trade.net < 0);
    assert.ok(Math.abs(trade.net - (trade.pnl - trade.fee - trade.funding)) < 1e-7);
    assert.equal(store.snapshot.cursor, start + 2 * step);
    assert.equal(store.snapshot.balance, 1000 + trade.net);
  });

  test(id + " honors the group slot, a concurrent reservation, and stop during a market read", async () => {
    for (const guard of ["group", "reservation", "stop"]) {
      const store = memoryStore();
      const bot = await create(key, store);
      if (guard === "group") bot.groupCoordinator = { canEnter: async () => ({ allowed: false }) };
      if (guard === "reservation") {
        const save = store.save.bind(store);
        store.save = async (...args) => args[3].position ? null : save(...args);
      }
      if (guard === "stop") bot.portfolio.load = async () => { bot.portfolio.controller.abort(); };
      await bot.portfolio.tick(start + step);
      assert.equal(store.writes, guard === "stop" ? 0 : 1);
      assert.equal(bot.state.openPositions.length, 0);
      assert.equal(store.closed.length, 0);
    }
  });
}

test("R3-A short receives positive funding exactly once and charges both fees", async () => {
  const store = memoryStore();
  const bot = await create("BREAKOUT_STORM", store, start, fixture(true));
  await bot.portfolio.tick(start + HOUR);
  assert.equal(bot.state.openPositions[0].side, "SHORT");
  await bot.portfolio.tick(start + 2 * HOUR);
  const [trade] = store.closed;
  assert.ok(trade.funding < 0);
  assert.equal(trade.funding, -trade.size * 490 * 0.001);
  assert.ok(Math.abs(trade.net - (trade.pnl - trade.fee - trade.funding)) < 1e-7);
});
