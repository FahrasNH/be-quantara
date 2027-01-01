/**
 * Regression: dataset expansion pins each Mean Drift component without overriding geometry.
 */
"use strict";

const assert = require("node:assert/strict");
const { describe, test } = require("node:test");
const {
  buildConfig,
  ensureDatasetComponentIsolation,
} = require("../scripts/dataset-expand/lib/runDatasetExpand");
const { DATASET_EXPAND_STRATEGIES } = require("../scripts/dataset-expand/lib/strategyRegistry");
const { STRATEGIES } = require("../src/config/strategyDefaults");

test("dataset jobs only expose Mean Drift components", () => {
  assert.deepEqual(DATASET_EXPAND_STRATEGIES.map(s => s.key).sort(),
    ["MEAN_REVERSION", "STATISTICAL_ARBITRAGE", "SUPPLY_AND_DEMAND"]);
  for (const { key } of DATASET_EXPAND_STRATEGIES) {
    const cfg = ensureDatasetComponentIsolation(key, {});
    assert.deepEqual(cfg.selectedComponents, [key]);
    assert.deepEqual(cfg.mdActiveRacers, [key]);
    const explicit = ["SUPPLY_AND_DEMAND", "MEAN_REVERSION"];
    assert.deepEqual(ensureDatasetComponentIsolation(key, { selectedComponents: explicit }), { selectedComponents: explicit });
  }
});

describe("buildConfig BE SSOT parity", () => {
  test("buildConfig for each key isolates + leaves geometry to BE SSOT", () => {
    for (const { key } of DATASET_EXPAND_STRATEGIES) {
      const cfg = buildConfig(key, "Scalping", false);
      assert.deepEqual(cfg.selectedComponents, [key], `${key} isolation`);
      assert.equal(cfg.typeOverrides, undefined, `${key} must not send typeOverrides`);
      // Must not poison empty overrides or FE-only geometry stamps.
      assert.equal(cfg.smcSweepVolMult, undefined, `${key} no smcSweep override`);
      assert.equal(cfg.maxVolumeRatio, undefined, `${key} no BR floor override`);
      assert.equal(cfg.bbStdDevA, undefined, `${key} no MR bb override`);
    }
  });

  test("BE SSOT entry knobs locked (FE Advance must mirror these)", () => {
    const mr = STRATEGIES.MEAN_REVERSION;
    assert.equal(mr.bbStdDevA, 1.5);
    assert.equal(mr.bbStdDevB, 2.0);
    assert.equal(mr.minVolRatio, 0.7);
  });
});
