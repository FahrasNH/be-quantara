"use strict";

/**
 * Dry-run execution policy.
 *
 * Tier entitlement determines the dry-run strategy list. This module validates
 * and normalizes the list passed by the route, resume flow, and coordinator;
 * it must never replace an empty or invalid list with a global strategy pool.
 */

const { getAllDryRunComponentPool } = require("./strategies");

const { ingressNormalizeStrategyKey, isPortfolioStrategy, isRetiredStrategy } = require("./strategyKeyNormalizer");

const DRY_RUN_NEWS_STRATEGY_KEY = "GROK_NEWS_TRADING";
const DRY_RUN_DEFAULT_STRATEGY_KEY = "AF_BOS_DISPLACEMENT";
const DRY_RUN_COMPONENT_STRATEGIES = Object.freeze(getAllDryRunComponentPool());

function isDryRunMode(value) {
  return value !== false && value !== "false" && value !== 0;
}

function forSymbol(strategies, symbol) {
  if (!symbol || String(symbol).toUpperCase() === "BTCUSDT") return strategies;
  return strategies.filter(key => !isPortfolioStrategy(key));
}

function resolveRuntimeStrategyKey(strategyKey, dryRun, symbol) {
  const raw = String(strategyKey || DRY_RUN_DEFAULT_STRATEGY_KEY).trim().toUpperCase();
  const requested = ingressNormalizeStrategyKey(raw);
  if (isRetiredStrategy(requested)) throw new Error("Strategi sudah dihapus: " + raw);
  if (isPortfolioStrategy(requested)) {
    if (!isDryRunMode(dryRun)) throw new Error(requested + " hanya tersedia untuk dry-run.");
    if (!forSymbol([requested], symbol).length) throw new Error(requested + " hanya mendukung BTCUSDT.");
  }
  if (!isDryRunMode(dryRun)) {
    if (isDryRunNewsStrategy(requested)) throw new Error("News hanya tersedia untuk dry-run.");
    return raw;
  }
  if (isDryRunNewsStrategy(requested) || DRY_RUN_COMPONENT_STRATEGIES.includes(requested)) return requested;
  throw new Error("Strategi dry-run tidak dikenal: " + raw);
}

function resolveDryRunStrategies(strategies, dryRun, symbol) {
  const list = (Array.isArray(strategies) ? strategies : []).filter(Boolean);
  if (!isDryRunMode(dryRun)) {
    return list.map(key => resolveRuntimeStrategyKey(key, false, symbol));
  }
  const selected = list.map(key => ingressNormalizeStrategyKey(key));
  const valid = selected.filter(key => DRY_RUN_COMPONENT_STRATEGIES.includes(key));
  return forSymbol([...new Set(valid)], symbol);
}

function isDryRunNewsStrategy(strategyKey) {
  return String(strategyKey || "").toUpperCase() === DRY_RUN_NEWS_STRATEGY_KEY;
}

module.exports = {
  DRY_RUN_NEWS_STRATEGY_KEY,
  DRY_RUN_DEFAULT_STRATEGY_KEY,
  DRY_RUN_COMPONENT_STRATEGIES,
  forSymbol,
  isDryRunMode,
  resolveRuntimeStrategyKey,
  resolveDryRunStrategies,
  isDryRunNewsStrategy,
};
