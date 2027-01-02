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
const { isPortfolioStrategy, isRetiredStrategy } = require("../src/config/strategyKeyNormalizer");

test("dataset expansion no longer exposes retired Mean Drift components", () => {
  assert.deepEqual(DATASET_EXPAND_STRATEGIES, []);
  for (const key of ["SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"]) {
    assert.equal(isRetiredStrategy(key), true);
  }
  assert.equal(isPortfolioStrategy("MEAN_REVERSION"), true);
});

describe("dataset expansion routes fixed profiles to their dedicated runner", () => {
  test("legacy Mean Drift component jobs are rejected", () => {
    assert.throws(() => buildConfig("SUPPLY_AND_DEMAND", "Swing", false), /Strategi sudah dihapus/);
    assert.throws(() => buildConfig("STATISTICAL_ARBITRAGE", "Swing", false), /Strategi sudah dihapus/);
    assert.throws(() => ensureDatasetComponentIsolation("SUPPLY_AND_DEMAND"), /Strategi sudah dihapus/);
  });

  test("fixed Mean Drift profile is not routed through the legacy type runner", () => {
    assert.throws(() => buildConfig("MEAN_REVERSION", "Swing", false), /backtest portofolio BTCUSDT/);
    assert.throws(() => ensureDatasetComponentIsolation("MEAN_REVERSION"), /backtest portofolio BTCUSDT/);
  });
});
