"use strict";

const assert = require("node:assert/strict");
const {
  TRADE_TYPES,
  TRADE_TYPE_TIMEFRAMES,
  STRATEGY_RISK_GEOMETRY,
  RISK_REWARD_SENSITIVITY_GRID,
  resolveStrategyTimeframe,
  materializeRiskGeometry,
  resolveRiskGeometry,
  validateResearchProfiles,
} = require("../src/config/strategyResearchConfig");
const {
  STRATEGIES,
  resolveStrategyDefaults,
} = require("../src/config/strategyDefaults");
const {
  TYPE_TF,
  TREND_FOLLOWING_TYPE_TF,
  normalizeActiveTypes,
  filterActiveTypes,
  timeframeForStrategy,
} = require("../src/modules/backtest/services/runBacktestJob");

const STRATEGY_KEYS = [
  "SMART_MONEY_CONCEPTS",
  "WYCKOFF",
  "VOLUME_SPREAD_ANALYSIS",
  "TREND_FOLLOWING",
  "MARKET_STRUCTURE",
  "AUCTION_MARKET_THEORY",
  "MEAN_REVERSION",
  "SUPPLY_AND_DEMAND",
  "STATISTICAL_ARBITRAGE",
  "BREAKOUT_RETEST",
  "ICT_STYLE_TRADING",
  "LIQUIDATION_SQUEEZE",
];

assert.deepEqual(TRADE_TYPES, ["Scalping", "Intraday", "Swing"]);
assert.deepEqual(TYPE_TF, TRADE_TYPE_TIMEFRAMES);
assert.equal(TREND_FOLLOWING_TYPE_TF.Scalping.trend, "4h");
assert.equal(TREND_FOLLOWING_TYPE_TF.Intraday.trend, "4h");
assert.equal(TREND_FOLLOWING_TYPE_TF.Swing.trend, "1w");
assert.deepEqual(timeframeForStrategy("TREND_FOLLOWING", "Intraday"), {
  entry: "15m",
  middle: "1h",
  trend: "4h",
});
assert.deepEqual(resolveStrategyTimeframe("SMART_MONEY_CONCEPTS", "C"), {
  entry: "4h",
  trend: "1w",
});
assert.equal(normalizeActiveTypes(undefined), null);
assert.deepEqual(normalizeActiveTypes(["C", "Swing", "invalid"]), ["Swing"]);
assert.deepEqual(filterActiveTypes(["Scalping", "Intraday", "Swing"], ["Swing"], "TEST"), ["Swing"]);
assert.throws(
  () => filterActiveTypes(["Scalping", "Intraday", "Swing"], [], "TEST"),
  /activeTypes did not match TEST/,
);

const profileValidation = validateResearchProfiles();
assert.equal(profileValidation.valid, true, profileValidation.errors.join("; "));
assert.deepEqual(RISK_REWARD_SENSITIVITY_GRID, [1.5, 2.0, 2.5, 3.0]);

for (const strategyKey of STRATEGY_KEYS) {
  assert.ok(STRATEGIES[strategyKey], `${strategyKey} config missing`);
  for (const tradeType of TRADE_TYPES) {
    const geometry = STRATEGY_RISK_GEOMETRY[strategyKey][tradeType];
    assert.ok(geometry.slAtrMult > 0, `${strategyKey}.${tradeType} SL missing`);
    assert.ok(geometry.tpAtrMult > 0, `${strategyKey}.${tradeType} TP missing`);

    const resolved = resolveStrategyDefaults(strategyKey);
    const leg = resolved.typeOverrides[tradeType];
    assert.equal(leg.slAtrMult, geometry.slAtrMult, `${strategyKey}.${tradeType} SL not materialized`);
    assert.equal(leg.tpAtrMult, geometry.tpAtrMult, `${strategyKey}.${tradeType} TP not materialized`);
  }
}

const existingWins = materializeRiskGeometry("ICT_STYLE_TRADING", {
  Intraday: { slAtrMult: 1.25, tpAtrMult: 2.75, customGate: true },
});
assert.equal(existingWins.Intraday.slAtrMult, 1.25);
assert.equal(existingWins.Intraday.tpAtrMult, 2.75);
assert.equal(existingWins.Intraday.customGate, true);
assert.equal(existingWins.Swing.slAtrMult, 1.5);

const resolvedGeometry = resolveRiskGeometry(
  "LIQUIDATION_SQUEEZE",
  "Swing",
  resolveStrategyDefaults("LIQUIDATION_SQUEEZE"),
);
assert.equal(resolvedGeometry.slAtrMult, 1.6);
assert.equal(resolvedGeometry.tpAtrMult, 2.8);
assert.equal(resolvedGeometry.plannedRR, 1.75);
assert.equal(resolvedGeometry.source, "leg-override");

console.log("strategy-research-config tests passed");
