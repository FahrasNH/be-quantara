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
const { resolveExecutionStrategies } = require("../src/modules/users/services/entitlement");
const history = require("../src/modules/backtest/services/HistoricalKlinesService");
const { readPortfolioReferencePrice } = require("../src/modules/trading/services/portfolioCandles");

const start = Date.UTC(2026, 0, 1);
const profiles = [["AF_BOS_DISPLACEMENT", "AF-BOS-D1-H4-R1", HOUR],
  ["TREND_SURGE", "P4-55", M5], ["BREAKOUT_STORM", "BS-R3-A", HOUR]];
const retired = ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS", "AF_SMC",
  "AF_WYCKOFF", "AF_VSA", "SMC", "VSA", "WYCKOFF_METHOD",
  "TREND_FOLLOWING", "MARKET_STRUCTURE", "AUCTION_MARKET_THEORY",
  "BREAKOUT_RETEST", "ICT_STYLE_TRADING", "LIQUIDATION_SQUEEZE", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE",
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
  for (const parameters of [
    { selectedComponents: ["BS_BR"] }, { selectedComponents: ["AF_SMC"] },
    { afActiveRacers: ["VOLUME_SPREAD_ANALYSIS"] }, { typeOverrides: { Swing: { smcMinVotes: 3 } } },
  ]) {
    await assert.rejects(runBacktestJob({}, "tester", {
      strategyKey: "ADAPTIVE_FUSION", sym: "BTCUSDT", parameters,
    }), /dihapus/);
  }
});

test("dry-run resolver never restores a global pool when no tier strategies are supplied", () => {
  assert.deepEqual(resolveDryRunStrategies([], true, "BTCUSDT"), []);
  assert.deepEqual(resolveDryRunStrategies([], true, "ETHUSDT"), []);
});

test("dry-run resolver keeps supplied tier strategies and removes BTC portfolios on other pairs", () => {
  const tierPool = ["AF_BOS_DISPLACEMENT", "TREND_SURGE", "MEAN_REVERSION", "BREAKOUT_STORM"];
  const all = resolveDryRunStrategies(tierPool, true, "BTCUSDT");
  assert.equal(new Set(all).size, 4);
  assert.deepEqual(resolveDryRunStrategies(tierPool, true, "ETHUSDT"),
    []);
  for (const key of ["AF_BOS_DISPLACEMENT", "ADAPTIVE_FUSION", "AF", "TREND_SURGE", "TS", "BREAKOUT_STORM", "BS"]) {
    assert.throws(() => new AdaptiveStrategyEngine({ strategyKey: key, symbol: "ETHUSDT", dryRun: true }), /BTCUSDT/);
    assert.throws(() => new AdaptiveStrategyEngine({ strategyKey: key, symbol: "BTCUSDT", dryRun: false }), /dry-run/);
  }
});

test("Adaptive Fusion Foundry uses its fixed portfolio simulator in dry-run", async () => {
  const store = memoryStore();
  const engine = new AdaptiveStrategyEngine({ capital: 1000, exchangeType: "binance", dryRun: true,
    symbol: "BTCUSDT", userId: "tester", botId: "foundry" });
  assert.equal(engine.config.strategyKey, "AF_BOS_DISPLACEMENT");
  assert.equal(engine.config.profileId, "AF-BOS-D1-H4-R1");
  assert.equal(engine.client, null);
  engine._log = () => {};
  Object.assign(engine.portfolio, {
    store,
    load: async () => ({
      daily: Array.from({ length: 110 }, (_, i) => bar(start - (110 - i) * DAY, 500 + i)),
      fourHours: [],
      spotHours: [bar(start, 510)],
      perpHours: [],
      funding: [],
    }),
  });
  await engine.portfolio.start(start);
  engine.sessionId = 1;
  engine.state.running = true;
  await engine.portfolio.tick(start + HOUR);
  assert.equal(store.writes, 1);
  assert.equal(store.snapshot.balance, 1000);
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
    const fourHours = past(4 * HOUR);
    fourHours[fourHours.length - 1] = {
      ...bar(start - 4 * HOUR, bear ? price - 3 : price + 3), open: price,
      ...(bear ? { high: price + 1 } : { low: price - 1 }),
    };
    return { daily, fourHours, spotHours: bars, perpHours: bars, funding: bear ? [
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

async function create(key, store, now = start, load = fixture(), exchangeType = "binance", readPrice) {
  const engine = new AdaptiveStrategyEngine({ strategyKey: key, capital: 1000, exchangeType,
    dryRun: true, symbol: "BTCUSDT", userId: "tester", botId: "one" });
  assert.equal(engine.client, null);
  engine._log = () => {};
  Object.assign(engine.portfolio, { store, load });
  if (readPrice) engine.portfolio.readPrice = readPrice;
  await engine.portfolio.start(now);
  engine.sessionId = 1;
  engine.state.running = true;
  return engine;
}

const btcTiers = [
  ["FOUNDRY", ...profiles[0]], ["FORGE", ...profiles[1]], ["MINT", ...profiles[2]],
  ["VAULT", "MEAN_REVERSION", "MD-EMA30-1D-R5", HOUR],
];

function coinFixture(bear = false) {
  const load = fixture(bear);
  return async (config, from, until, resume) => {
    const data = await load(config, from, until);
    if (config.strategyKey === "MEAN_REVERSION" && !resume) {
      const warmup = Array.from({ length: 120 * 24 }, (_, i) =>
        bar(start + (i - 120 * 24) * HOUR, bear ? 620 - Math.floor(i / 24) : 380 + Math.floor(i / 24)));
      data.spotHours = [...warmup, ...data.spotHours];
    }
    data.funding = [{ timestamp: start + HOUR, fundingRate: 0.001, markPrice: 510 }];
    return data;
  };
}

for (const [tier, key, id, step] of btcTiers) {
  test(tier + " selects one BTC profile and live fails closed before constructing a client", () => {
    assert.deepEqual(resolveExecutionStrategies(tier, "dry"), [key]);
    assert.deepEqual(resolveExecutionStrategies(tier, "live"), []);
    assert.equal(strategyProblem(key, false, "BTCUSDT").code, "STRATEGY_DRYRUN_ONLY");
    assert.throws(() => new AdaptiveStrategyEngine({
      strategyKey: key, symbol: "BTCUSDT", exchangeType: "bitget", dryRun: false,
    }), /dry-run/i);
  });

  test(id + " Bitget Coin-M opens, checkpoints and settles exactly once in BTC", async () => {
    const store = memoryStore();
    const bot = await create(key, store, start, coinFixture(), "bitget", async () => 510);
    assert.equal(bot.config.profileId, id);
    assert.equal(bot.state.startCapital, 1000 / 510);
    await bot.portfolio.tick(start + step);
    const order = store.snapshot.position;
    assert.equal(order?.side, "LONG");
    assert.equal(order.instrument, "coin_m_perpetual");
    assert.equal(order.sizeUnit, "USD");
    assert.equal(order.size % 5, 0);
    assert.equal(order.marginUnit, "BTC");
    assert.equal(store.snapshot.referencePrice, 510);
    const restart = await create(key, store, start + 2 * step, coinFixture(), "bitget",
      () => assert.fail("A restart cannot reprice the allocation"));
    assert.equal(restart.state.startCapital, 1000 / 510);
    await restart.portfolio.tick(start + 2 * step);
    await restart.portfolio.tick(start + 2 * step);
    assert.equal(store.closed.length, 1);
    const [t] = store.closed;
    assert.equal(t.marginModel, "coin_m");
    assert.equal(t.pnlCurrency, "BTC");
    assert.ok(t.pnl < 0 && t.fee > 0 && t.funding > 0);
    assert.ok(Math.abs(t.pnl - t.size * (1 / t.entry - 1 / t.exitPrice)) < 1e-12);
    assert.ok(Math.abs(t.net - (t.pnl - t.fee - t.funding)) < 1e-12);
    assert.ok(Math.abs(restart.getState().netPnL - t.net) < 1e-12);
    assert.ok(Math.abs(store.snapshot.balance - (1000 / 510 + t.net)) < 1e-12);
  });
}

for (const key of ["AF_BOS_DISPLACEMENT", "BREAKOUT_STORM", "MEAN_REVERSION"]) {
  test(key + " Bitget short loses BTC on a price increase and receives positive funding", async () => {
    const store = memoryStore();
    const bot = await create(key, store, start, coinFixture(true), "bitget", async () => 490);
    await bot.portfolio.tick(start + HOUR);
    assert.equal(store.snapshot.position?.side, "SHORT");
    await bot.portfolio.tick(start + 2 * HOUR);
    const [trade] = store.closed;
    assert.ok(trade.exitPrice > trade.entry);
    assert.ok(trade.pnl < 0 && trade.net < 0);
    assert.ok(Math.abs(trade.funding + trade.size * 0.001 / 510) < 1e-12);
    assert.ok(Math.abs(trade.net - (trade.pnl - trade.fee - trade.funding)) < 1e-12);
  });
}

test("new Coin-M books cannot inherit an unversioned dollar balance", async () => {
  const store = memoryStore();
  store.snapshot = { exchange: "bitget", capital: 1000, balance: 1270, book: { cash: 1270 }, cursor: start };
  const bot = await create("BREAKOUT_STORM", store, start, coinFixture(), "bitget", async () => 510);
  await bot.portfolio.tick(start + HOUR);
  assert.ok(store.snapshot.balance < 2);
  assert.equal(store.snapshot.referencePrice, 510);
});

test("R5 rebuilds the daily signal after a flat restart without entering during downtime", async () => {
  const store = memoryStore();
  const load = coinFixture();
  const bot = await create("MEAN_REVERSION", store, start, load, "bitget", async () => 510);
  await bot.portfolio.tick(start + HOUR);
  await bot.portfolio.tick(start + 2 * HOUR);
  assert.equal(store.snapshot.position, null);
  const cash = store.snapshot.balance;
  const restarted = await create("MEAN_REVERSION", store, start + 5 * HOUR,
    async (config, from, until, resume) => {
      assert.equal(resume, null);
      assert.equal(from, start + 5 * HOUR);
      const rows = Array.from({ length: 6 }, (_, i) => bar(start + i * HOUR, 510));
      return { spotHours: rows, perpHours: rows.slice(-1), funding: [] };
    }, "bitget");
  await restarted.portfolio.tick(start + 6 * HOUR);
  assert.equal(store.snapshot.balance, cash);
  assert.equal(store.closed.length, 1);
  assert.equal(store.snapshot.book.signalState.lastTime, start + 5 * HOUR);
});

test("initial price uses the last closed five-minute candle and rejects missing prices", async t => {
  const config = { exchange: "bitget", strategyKey: "AF_BOS_DISPLACEMENT" };
  let rows = [bar(start - M5, 51_000), bar(start, 55_000)];
  t.mock.method(history, "createSpotSource", async (_, venue) => ({
    exchange: venue, market: "spot",
    read: async (symbol, tf, from, end) => {
      assert.deepEqual([symbol, tf, from, end], ["BTC/USDT", "5m", start - M5, start - 1]);
      return rows;
    },
  }));
  assert.equal(await readPortfolioReferencePrice(config, start + M5 - 1), 51_000);
  rows = [];
  await assert.rejects(readPortfolioReferencePrice(config, start + 1), /kosong/);
});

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
    assert.equal(trade.reason, key === "AF_BOS_DISPLACEMENT" ? "ATR/structure stop" : step === M5 ? "SL" : "atr_stop");
    assert.ok(trade.fee > 0 && trade.net < 0);
    assert.ok(Math.abs(trade.net - (trade.pnl - trade.fee - trade.funding)) < 1e-7);
    assert.equal(store.snapshot.cursor, start + 2 * step);
    assert.equal(store.snapshot.balance, 1000 + trade.net);
  });

  test(id + " honors the group slot, a concurrent reservation, and stop during a market read", async () => {
    for (const guard of ["group", "account", "reservation", "stop"]) {
      const store = memoryStore();
      const bot = await create(key, store);
      if (guard === "group") bot.groupCoordinator = { canEnter: async () => ({ allowed: false }) };
      if (guard === "account") bot._checkAccountOpenCap = async () => ({ allowed: false });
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

for (const key of ["AF_BOS_DISPLACEMENT", "BREAKOUT_STORM"]) test(key + " short receives positive funding exactly once and charges both fees", async () => {
  const store = memoryStore();
  const bot = await create(key, store, start, fixture(true));
  await bot.portfolio.tick(start + HOUR);
  assert.equal(bot.state.openPositions[0].side, "SHORT");
  await bot.portfolio.tick(start + 2 * HOUR);
  const [trade] = store.closed;
  assert.ok(trade.funding < 0);
  assert.equal(trade.funding, -trade.size * 490 * 0.001);
  assert.ok(Math.abs(trade.net - (trade.pnl - trade.fee - trade.funding)) < 1e-7);
});

test("Foundry simulates a stop on the entry candle identically in backtest and dry-run", async () => {
  const { simulate } = require("../src/core/strategy-engine/ts/adaptiveFusionBosDisplacement");
  const strategyKey = "AF_BOS_DISPLACEMENT";
  const inputs = await fixture()({ strategyKey }, start, start + HOUR);
  inputs.spotHours[0].low = 420;
  const simulated = simulate({
    ...inputs, from: start, until: start + HOUR, capital: 1000, enableFees: true, enableSlippage: true,
  });
  assert.equal(simulated.trades.length, 1);
  assert.equal(simulated.trades[0].reason, "ATR/structure stop");
  assert.ok(simulated.trades[0].pnl < 0);
  for (const allowed of [false, true]) {
    const store = memoryStore();
    const bot = await create(strategyKey, store, start, async () => inputs);
    bot._checkAccountOpenCap = async () => ({ allowed });
    await bot.portfolio.tick(start + HOUR);
    assert.equal(store.closed.length, allowed ? 1 : 0);
    assert.equal(store.snapshot.balance, allowed ? simulated.equity.at(-1).value : 1000);
    if (allowed) {
      assert.equal(store.closed[0].openTime, start);
      assert.equal(store.closed[0].closeTime, start);
      assert.equal(store.closed[0].net, simulated.trades[0].pnl);
    }
  }
});
