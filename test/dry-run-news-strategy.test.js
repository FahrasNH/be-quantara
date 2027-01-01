"use strict";

const assert = require("assert");
const {
  DRY_RUN_NEWS_STRATEGY_KEY,
  isDryRunMode,
  resolveRuntimeStrategyKey,
  resolveDryRunStrategies,
} = require("../src/config/dryRunNewsStrategy");
const { getStrategy } = require("../src/config/strategyDefaults");
const { strategyRegistry } = require("../src/core/strategy-engine");
const MultiStrategyCoordinator = require("../src/modules/trading/application/MultiStrategyCoordinator");

assert.strictEqual(isDryRunMode(undefined), true);
assert.strictEqual(isDryRunMode(false), false);
assert.strictEqual(isDryRunMode("false"), false);
assert.strictEqual(resolveRuntimeStrategyKey("ADAPTIVE_FUSION", true), "AF_BOS_DISPLACEMENT");
assert.throws(() => resolveRuntimeStrategyKey("SMART_MONEY_CONCEPTS", true), /dihapus/);
assert.strictEqual(resolveRuntimeStrategyKey(DRY_RUN_NEWS_STRATEGY_KEY, true), DRY_RUN_NEWS_STRATEGY_KEY);
assert.throws(() => resolveRuntimeStrategyKey("WYCKOFF", false), /dihapus/);
assert.deepStrictEqual(
  resolveDryRunStrategies([], true),
  [],
);
assert.deepStrictEqual(
  resolveDryRunStrategies(["AF_BOS_DISPLACEMENT", "TREND_SURGE"], true),
  ["AF_BOS_DISPLACEMENT", "TREND_SURGE"],
);
assert.deepStrictEqual(
  resolveDryRunStrategies(["MEAN_REVERSION"], false),
  ["MEAN_REVERSION"],
);

const strategy = getStrategy(DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.name, DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.signalType, DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.atrMinMult, 0.05);
assert.strictEqual(strategyRegistry.validate(DRY_RUN_NEWS_STRATEGY_KEY).valid, true);

const coordinator = new MultiStrategyCoordinator({
  userId: "policy-test",
  symbol: "BTCUSDT",
  strategies: ["AF_BOS_DISPLACEMENT", "TREND_SURGE"],
  totalCapital: 100,
  dryRun: true,
  engineFactory: () => ({}),
});
assert.deepStrictEqual(coordinator.strategies, ["AF_BOS_DISPLACEMENT", "TREND_SURGE"]);
assert.strictEqual(coordinator.capitalPerStrategy, 50);

const liveCoordinator = new MultiStrategyCoordinator({
  userId: "policy-live-test",
  symbol: "BTCUSDT",
  strategies: ["MEAN_REVERSION"],
  totalCapital: 100,
  dryRun: "false",
  engineFactory: () => ({}),
});
assert.deepStrictEqual(liveCoordinator.strategies, ["MEAN_REVERSION"]);
assert.strictEqual(liveCoordinator.dryRun, false);

console.log("dry-run-news-strategy.test.js: all assertions passed");
