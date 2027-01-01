"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { strategyRegistry } = require("#core/strategy-engine/index.js");
const PositionManager = require("#core/position-engine/PositionManager.js");

test("Foundry has one fixed engine, with no selectable component or live execution", () => {
  const engine = strategyRegistry.get("AF_BOS_DISPLACEMENT");
  assert.equal(strategyRegistry.get("ADAPTIVE_FUSION"), engine);
  assert.equal(strategyRegistry.get("AF"), engine);
  assert.equal(engine.config.name, "AF_BOS_DISPLACEMENT");
  assert.equal(engine.config.profileId, "AF-BOS-D1-H4-R1");
  assert.equal(engine.config.dryRunOnly, true);
  assert.equal(engine.getRiskConfig().maxPositions, 1);
  assert.equal(engine.getComponentKeys, undefined);
  assert.throws(() => engine.runPortfolio({}, { paper: false }), /Dry Run/);
  for (const retired of ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"]) {
    assert.equal(strategyRegistry.get(retired), null);
  }
});

test("PositionManager enforces per-symbol and portfolio limits", () => {
  const pm = new PositionManager(2);
  assert.equal(pm.canOpenNewPosition("BTCUSDT").allowed, true);
  pm.addPosition({ id: "pos_1", symbol: "BTCUSDT", side: "LONG", entry: 50000, strategyKey: "AF_BOS_DISPLACEMENT" });
  assert.equal(pm.canOpenNewPosition("BTCUSDT").allowed, false);
  assert.equal(pm.canOpenNewPosition("ETHUSDT").allowed, true);
  pm.addPosition({ id: "pos_2", symbol: "ETHUSDT", side: "SHORT", entry: 3000, strategyKey: "MEAN_REVERSION" });
  assert.equal(pm.positions.size, 2);
  assert.equal(pm.canOpenNewPosition("SOLUSDT").allowed, false);
});
