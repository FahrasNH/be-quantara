/**
 * entitlement execution pool + dry-run relaxations — unit tests
 */
"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const {
  resolveExecutionStrategies,
  filterStrategiesByMode,
} = require("../src/services/entitlement");
const { resolveStrategyDefaults } = require("../src/config/strategyDefaults");
const {
  getComponentPoolForTier,
} = require("../src/config/strategies");
const { strategyProblem } = require("../src/shared/middleware/strategyGuard");
const { resolveRuntimeStrategyKey } = require("../src/config/dryRunNewsStrategy");

test("FOUNDRY dry-run is limited to strategies unlocked by its tier", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "dry");
  assert.deepEqual(keys, getComponentPoolForTier("FOUNDRY"));
  assert.deepEqual(keys, ["AF_BOS_DISPLACEMENT"]);
});

test("FOUNDRY live has no strategy until Adaptive Fusion is approved for live orders", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "live");
  assert.deepEqual(keys, []);
});

test("MINT dry-run uses only Breakout Storm", () => {
  const keys = resolveExecutionStrategies("MINT", "dry");
  assert.deepEqual(keys, getComponentPoolForTier("MINT"));
  assert.deepEqual(keys, ["BREAKOUT_STORM"]);
});

test("VAULT dry-run uses only Mean Drift R5", () => {
  const keys = resolveExecutionStrategies("VAULT", "dry");
  assert.deepEqual(keys, getComponentPoolForTier("VAULT"));
  assert.deepEqual(keys, ["MEAN_REVERSION"]);
});

test("each dry-run tier receives only its own pool", () => {
  assert.deepEqual(getComponentPoolForTier("FOUNDRY"), ["AF_BOS_DISPLACEMENT"]);
  assert.deepEqual(getComponentPoolForTier("FORGE"), ["TREND_SURGE"]);
  assert.deepEqual(getComponentPoolForTier("MINT"), ["BREAKOUT_STORM"]);
  assert.deepEqual(getComponentPoolForTier("VAULT"), ["MEAN_REVERSION"]);
  assert.deepEqual(resolveExecutionStrategies("FORGE", "dry"), ["TREND_SURGE"]);
  assert.deepEqual(resolveExecutionStrategies("MINT", "dry"), ["BREAKOUT_STORM"]);
  assert.deepEqual(resolveExecutionStrategies("VAULT", "live"), []);
});

test("removed Foundry strategies are rejected while the historical umbrella maps to the new profile", () => {
  for (const key of ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"]) {
    assert.equal(strategyProblem(key, true, "BTCUSDT")?.code, "STRATEGY_RETIRED");
    assert.throws(() => resolveRuntimeStrategyKey(key, true, "BTCUSDT"), /dihapus/);
    assert.ok(!getComponentPoolForTier("FOUNDRY").includes(key));
  }
  assert.equal(resolveRuntimeStrategyKey("ADAPTIVE_FUSION", true, "BTCUSDT"), "AF_BOS_DISPLACEMENT");
  assert.equal(strategyProblem("ADAPTIVE_FUSION", true, "BTCUSDT"), null);
});

test("dry filter keeps only supplied component keys", () => {
  const dry = filterStrategiesByMode(
    ["AF_BOS_DISPLACEMENT", "BREAKOUT_STORM", "NOT_A_STRATEGY"],
    "dry",
  );
  assert.deepEqual(dry, ["AF_BOS_DISPLACEMENT", "BREAKOUT_STORM"]);
});

test("Foundry uses the fixed BTC profile without voter or sequence controls", () => {
  const config = resolveStrategyDefaults("AF_BOS_DISPLACEMENT");
  assert.equal(config.profileId, "AF-BOS-D1-H4-R1");
  assert.equal(config.dryRunOnly, true);
  assert.equal(config.afActiveVoters, undefined);
  assert.equal(config.smcUseSequenceEngine, undefined);
});
