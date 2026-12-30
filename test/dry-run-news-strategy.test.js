"use strict";

const assert = require("assert");
const {
  DRY_RUN_NEWS_STRATEGY_KEY,
  DRY_RUN_COMPONENT_STRATEGIES,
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
assert.strictEqual(resolveRuntimeStrategyKey("SMART_MONEY_CONCEPTS", true), "SMART_MONEY_CONCEPTS");
assert.strictEqual(resolveRuntimeStrategyKey(DRY_RUN_NEWS_STRATEGY_KEY, true), DRY_RUN_NEWS_STRATEGY_KEY);
assert.throws(() => resolveRuntimeStrategyKey("TREND_FOLLOWING", false), { code: "STRATEGY_RETIRED" });
assert.deepStrictEqual(
  resolveDryRunStrategies([], true),
  DRY_RUN_COMPONENT_STRATEGIES,
);
assert.deepStrictEqual(
  resolveDryRunStrategies(["SMART_MONEY_CONCEPTS", "WYCKOFF"], true),
  ["SMART_MONEY_CONCEPTS", "WYCKOFF"],
);
assert.deepStrictEqual(
  resolveDryRunStrategies(["SMART_MONEY_CONCEPTS", "WYCKOFF"], false),
  ["SMART_MONEY_CONCEPTS", "WYCKOFF"],
);

const strategy = getStrategy(DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.name, DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.signalType, DRY_RUN_NEWS_STRATEGY_KEY);
assert.strictEqual(strategy.atrMinMult, 0.05);
assert.strictEqual(strategyRegistry.validate(DRY_RUN_NEWS_STRATEGY_KEY).valid, true);

const coordinator = new MultiStrategyCoordinator({
  userId: "policy-test",
  symbol: "BTCUSDT",
  strategies: [],
  totalCapital: 100,
  dryRun: true,
  engineFactory: () => ({}),
});
assert.deepStrictEqual(coordinator.strategies, DRY_RUN_COMPONENT_STRATEGIES);
assert.strictEqual(coordinator.capitalPerStrategy, 100 / DRY_RUN_COMPONENT_STRATEGIES.length);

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
