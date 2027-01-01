/**
 * Strategy System — Main Export (v2.0 Umbrella Architecture)
 *
 * Central point for importing strategy-related modules.
 */

// Base classes
const StrategyBase     = require("./base/StrategyBase");
const UmbrellaStrategy = require("./base/UmbrellaStrategy");

// Component implementations
const SmartMoneyConceptsStrategy = require("./implementations/SmartMoneyConceptsStrategy");
const WyckoffStrategy            = require("./implementations/WyckoffStrategy");
const VsaStrategy                = require("./implementations/VsaStrategy");
const MeanReversionStrategy      = require("./implementations/MeanReversionStrategy");
const SupplyDemandStrategy       = require("./implementations/SupplyDemandStrategy");
const StatisticalArbitrageStrategy = require("./implementations/StatisticalArbitrageStrategy");
const GrokAiTradingStrategy      = require("./implementations/GrokAiTradingStrategy");

// Umbrella wrappers
const AdaptiveFusionUmbrella = require("./umbrellas/AdaptiveFusionUmbrella");
const TrendSurgeStrategy     = require("./implementations/TrendSurgeStrategy");
const MeanDriftUmbrella      = require("./umbrellas/MeanDriftUmbrella");
const BreakoutStormStrategy  = require("./implementations/BreakoutStormStrategy");

// Registry
const { StrategyRegistry, strategyRegistry } = require("./StrategyRegistry");

module.exports = {
  // Base classes
  StrategyBase,
  UmbrellaStrategy,

  // Component implementations
  SmartMoneyConceptsStrategy,
  WyckoffStrategy,
  VsaStrategy,
  MeanReversionStrategy,
  SupplyDemandStrategy,
  StatisticalArbitrageStrategy,
  GrokAiTradingStrategy,

  // Umbrella wrappers
  AdaptiveFusionUmbrella,
  TrendSurgeStrategy,
  MeanDriftUmbrella,
  BreakoutStormStrategy,

  // Registry
  StrategyRegistry,
  strategyRegistry,

  // Convenience methods
  getStrategy:           (key) => strategyRegistry.get(key),
  getDefaultStrategy:    ()    => strategyRegistry.getDefault(),
  listStrategies:        ()    => strategyRegistry.listAll(),
  listEnabledStrategies: ()    => strategyRegistry.listEnabled(),
  registerStrategy:      (key, instance) => strategyRegistry.register(key, instance),
  validateStrategy:      (key) => strategyRegistry.validate(key),
};
