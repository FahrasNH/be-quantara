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
  getComponentPoolUpToTier,
} = require("../src/config/strategies");
const { strategyProblem } = require("../src/shared/middleware/strategyGuard");
const { resolveRuntimeStrategyKey } = require("../src/config/dryRunNewsStrategy");

test("FOUNDRY dry-run is limited to strategies unlocked by its tier", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "dry");
  assert.deepEqual(keys, getComponentPoolUpToTier("FOUNDRY"));
});

test("FOUNDRY live has no strategy until Adaptive Fusion is approved for live orders", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "live");
  assert.deepEqual(keys, []);
});

test("VAULT dry-run includes the cumulative component pool unlocked by Vault", () => {
  const keys = resolveExecutionStrategies("VAULT", "dry");
  assert.deepEqual(keys, getComponentPoolUpToTier("VAULT"));
});

test("getComponentPoolUpToTier accumulates tiers", () => {
  assert.deepEqual(getComponentPoolUpToTier("FOUNDRY"), ["AF_BOS_DISPLACEMENT"]);
  assert.deepEqual(getComponentPoolUpToTier("FORGE"), ["AF_BOS_DISPLACEMENT", "TREND_SURGE"]);
});

test("removed Foundry strategies are rejected while the historical umbrella maps to the new profile", () => {
  for (const key of ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"]) {
    assert.equal(strategyProblem(key, true, "BTCUSDT")?.code, "STRATEGY_RETIRED");
    assert.throws(() => resolveRuntimeStrategyKey(key, true, "BTCUSDT"), /dihapus/);
    assert.ok(!getComponentPoolUpToTier("FOUNDRY").includes(key));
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
