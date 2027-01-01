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
const { applyDryRunStrategyRelaxations } = require("../src/config/dryRunStrategyRelaxations");
const {
  getComponentPoolUpToTier,
} = require("../src/config/strategies");

test("FOUNDRY dry-run is limited to strategies unlocked by its tier", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "dry");
  assert.deepEqual(keys, getComponentPoolUpToTier("FOUNDRY"));
});

test("FOUNDRY live → single umbrella key", () => {
  const keys = resolveExecutionStrategies("FOUNDRY", "live");
  assert.deepEqual(keys, ["SMART_MONEY_CONCEPTS"]);
});

test("VAULT dry-run includes the cumulative component pool unlocked by Vault", () => {
  const keys = resolveExecutionStrategies("VAULT", "dry");
  assert.deepEqual(keys, getComponentPoolUpToTier("VAULT"));
});

test("getComponentPoolUpToTier accumulates tiers", () => {
  assert.equal(getComponentPoolUpToTier("FORGE").length, 4);
});

test("dry filter keeps only supplied component keys", () => {
  const dry = filterStrategiesByMode(
    ["SMART_MONEY_CONCEPTS", "BREAKOUT_STORM", "NOT_A_STRATEGY"],
    "dry",
  );
  assert.deepEqual(dry, ["SMART_MONEY_CONCEPTS", "BREAKOUT_STORM"]);
});

test("applyDryRunStrategyRelaxations lowers SMC Intraday gates", () => {
  const out = applyDryRunStrategyRelaxations({
    dryRun: true,
    strategyKey: "SMART_MONEY_CONCEPTS",
    typeOverrides: {
      Intraday: { smcMinConfidenceIntraday: 80, smcBlockAllInChop: true },
      Scalping: { smcRequireObRetest: true },
    },
  });
  assert.equal(out.typeOverrides.Intraday.smcMinConfidenceIntraday, 65);
  assert.equal(out.typeOverrides.Intraday.smcBlockAllInChop, false);
  assert.equal(out.typeOverrides.Scalping.smcRequireObRetest, false);
});

test("applyDryRunStrategyRelaxations skipped for live", () => {
  const cfg = {
    dryRun: false,
    strategyKey: "SMART_MONEY_CONCEPTS",
    typeOverrides: { Intraday: { smcBlockAllInChop: true } },
  };
  assert.deepEqual(applyDryRunStrategyRelaxations(cfg), cfg);
});
