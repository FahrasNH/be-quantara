"use strict";

/**
 * Research-time configuration shared by backtest and live configuration
 * resolution.
 *
 * Keep this file deliberately boring: it is the catalogue for the two axes
 * that are easiest to accidentally drift between strategy classes, the
 * backtest runner, and the UI:
 *
 *   1. entry/HTF timeframe per trade type;
 *   2. the effective ATR SL/TP geometry per strategy leg.
 *
 * Entry rules remain in their strategy modules. This registry only makes the
 * execution geometry explicit and auditable. Existing explicit overrides win
 * over the registry, so adding a new strategy-specific knob does not get
 * silently overwritten here.
 */

const {
  normalizeStrategyKey,
  normalizeTradeTypeKey,
} = require("./strategyKeyNormalizer");

const TRADE_TYPES = Object.freeze(["Scalping", "Intraday", "Swing"]);

const TRADE_TYPE_TIMEFRAMES = Object.freeze({
  Scalping: Object.freeze({ entry: "5m", trend: "1h" }),
  Intraday: Object.freeze({ entry: "15m", trend: "1h" }),
  Swing: Object.freeze({ entry: "4h", trend: "1w" }),
});

// Trend Following intentionally uses a quieter 4h middle/HTF context for
// the low and intraday legs. Swing remains 4h/1w. Other engines use the
// generic ladder above unless they receive an explicit strategy profile.
const STRATEGY_TIMEFRAME_OVERRIDES = Object.freeze({
  TREND_FOLLOWING: Object.freeze({
    Scalping: Object.freeze({ entry: "5m", middle: "1h", trend: "4h" }),
    Intraday: Object.freeze({ entry: "15m", middle: "1h", trend: "4h" }),
    Swing: Object.freeze({ entry: "4h", middle: "4h", trend: "1w" }),
  }),
});

/**
 * Effective geometry currently used by the real strategy classes when no
 * leg-level override exists. The values mirror those defaults exactly; the
 * purpose is to make them visible to the shared config resolver, not to tune
 * them in this refactor.
 */
const STRATEGY_RISK_GEOMETRY = Object.freeze({
  SMART_MONEY_CONCEPTS: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.8, tpAtrMult: 3.6 }),
    Swing: Object.freeze({ slAtrMult: 1.2, tpAtrMult: 3.6 }),
  }),
  WYCKOFF: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.0, tpAtrMult: 2.2 }),
    Swing: Object.freeze({ slAtrMult: 1.2, tpAtrMult: 2.2 }),
  }),
  VOLUME_SPREAD_ANALYSIS: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.2, tpAtrMult: 2.4 }),
    Swing: Object.freeze({ slAtrMult: 1.2, tpAtrMult: 2.4 }),
  }),
  TREND_FOLLOWING: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 2.0, tpAtrMult: 4.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Swing: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
  }),
  MARKET_STRUCTURE: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Swing: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
  }),
  AUCTION_MARKET_THEORY: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Swing: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
  }),
  MEAN_REVERSION: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    // The class default is ATR×1.4 with a 2R floor for component B.
    Intraday: Object.freeze({ slAtrMult: 1.4, tpAtrMult: 2.8 }),
    Swing: Object.freeze({ slAtrMult: 1.4, tpAtrMult: 2.8 }),
  }),
  SUPPLY_AND_DEMAND: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.4, tpAtrMult: 2.5 }),
    Swing: Object.freeze({ slAtrMult: 1.4, tpAtrMult: 2.5 }),
  }),
  STATISTICAL_ARBITRAGE: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 2.0 }),
    Swing: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 2.0 }),
  }),
  BREAKOUT_RETEST: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.7, tpAtrMult: 3.2 }),
    Swing: Object.freeze({ slAtrMult: 1.7, tpAtrMult: 3.2 }),
  }),
  ICT_STYLE_TRADING: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 2.5 }),
    Swing: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 2.5 }),
  }),
  LIQUIDATION_SQUEEZE: Object.freeze({
    Scalping: Object.freeze({ slAtrMult: 1.5, tpAtrMult: 3.0 }),
    Intraday: Object.freeze({ slAtrMult: 1.6, tpAtrMult: 2.8 }),
    Swing: Object.freeze({ slAtrMult: 1.6, tpAtrMult: 2.8 }),
  }),
});

// Research should vary a parameter region, not hunt for one magic number.
const RISK_REWARD_SENSITIVITY_GRID = Object.freeze([1.5, 2.0, 2.5, 3.0]);

function canonicalStrategyKey(strategyKey) {
  return normalizeStrategyKey(String(strategyKey || "").trim().toUpperCase());
}

function canonicalTradeType(tradeType) {
  const normalized = String(normalizeTradeTypeKey(tradeType) || "").toUpperCase();
  const canonical = {
    SCALPING: "Scalping",
    INTRADAY: "Intraday",
    SWING: "Swing",
  }[normalized];
  return canonical || null;
}

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Resolve the canonical entry/HTF pair for one strategy leg. */
function resolveStrategyTimeframe(strategyKey, tradeType) {
  const leg = canonicalTradeType(tradeType);
  if (!leg) return null;
  const strategy = canonicalStrategyKey(strategyKey);
  const profile = STRATEGY_TIMEFRAME_OVERRIDES[strategy]?.[leg]
    || TRADE_TYPE_TIMEFRAMES[leg];
  return {
    entry: profile.entry,
    ...(profile.middle ? { middle: profile.middle } : {}),
    trend: profile.trend,
  };
}

/**
 * Add explicit geometry only where the strategy config is currently relying
 * on a class fallback. Existing values always win.
 */
function materializeRiskGeometry(strategyKey, typeOverrides = {}) {
  const profile = STRATEGY_RISK_GEOMETRY[canonicalStrategyKey(strategyKey)];
  if (!profile) return { ...(typeOverrides || {}) };

  const current = typeOverrides && typeof typeOverrides === "object" && !Array.isArray(typeOverrides)
    ? typeOverrides
    : {};
  const output = { ...current };
  for (const leg of TRADE_TYPES) {
    const defaults = profile[leg];
    if (!defaults) continue;
    output[leg] = { ...defaults, ...(current[leg] || {}) };
  }
  return output;
}

/**
 * Read the effective explicit ATR geometry from a merged config. The resolver
 * reports the source so diagnostics can explain whether a value came from a
 * leg override, strategy config, or the research registry.
 */
function resolveRiskGeometry(strategyKey, tradeType, config = {}) {
  const leg = canonicalTradeType(tradeType);
  const strategy = canonicalStrategyKey(strategyKey);
  const legConfig = leg ? (config.typeOverrides?.[leg] || {}) : {};
  const registry = leg ? STRATEGY_RISK_GEOMETRY[strategy]?.[leg] : null;

  const slFromLeg = finitePositive(legConfig.slAtrMult);
  const tpFromLeg = finitePositive(legConfig.tpAtrMult);
  const slFromConfig = finitePositive(config.slAtrMult);
  const tpFromConfig = finitePositive(config.tpAtrMult);
  const slFromRegistry = finitePositive(registry?.slAtrMult);
  const tpFromRegistry = finitePositive(registry?.tpAtrMult);

  const slAtrMult = slFromLeg ?? slFromConfig ?? slFromRegistry;
  const tpAtrMult = tpFromLeg ?? tpFromConfig ?? tpFromRegistry;
  const source = slFromLeg || tpFromLeg
    ? "leg-override"
    : slFromConfig || tpFromConfig
      ? "strategy-config"
      : slFromRegistry || tpFromRegistry
        ? "research-registry"
        : "strategy-class-default";

  return {
    strategyKey: strategy,
    tradeType: leg,
    slAtrMult: slAtrMult ?? null,
    tpAtrMult: tpAtrMult ?? null,
    plannedRR: slAtrMult && tpAtrMult ? Number((tpAtrMult / slAtrMult).toFixed(4)) : null,
    source,
  };
}

function validateResearchProfiles() {
  const errors = [];
  for (const [strategy, profile] of Object.entries(STRATEGY_RISK_GEOMETRY)) {
    for (const leg of TRADE_TYPES) {
      const geometry = profile[leg];
      if (!geometry) {
        errors.push(`${strategy}.${leg}: missing geometry`);
        continue;
      }
      const sl = finitePositive(geometry.slAtrMult);
      const tp = finitePositive(geometry.tpAtrMult);
      if (!sl || !tp) errors.push(`${strategy}.${leg}: SL/TP must be positive`);
    }
  }
  return { valid: errors.length === 0, errors };
}

module.exports = {
  TRADE_TYPES,
  TRADE_TYPE_TIMEFRAMES,
  STRATEGY_TIMEFRAME_OVERRIDES,
  STRATEGY_RISK_GEOMETRY,
  RISK_REWARD_SENSITIVITY_GRID,
  resolveStrategyTimeframe,
  materializeRiskGeometry,
  resolveRiskGeometry,
  validateResearchProfiles,
};
