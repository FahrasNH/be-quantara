"use strict";

/**
 * Dry-run execution policy.
 *
 * Dry-run normally runs the full component pool for observation. Keep this
 * policy in one small module so every ingress path (route, resume, coordinator,
 * and engine) agrees on the same strategy list.
 */

const { getAllDryRunComponentPool } = require("./strategies");

const { normalizeStrategyKey, isPortfolioStrategy, isRetiredStrategy } = require("./strategyKeyNormalizer");

const DRY_RUN_NEWS_STRATEGY_KEY = "GROK_NEWS_TRADING";
const DRY_RUN_DEFAULT_STRATEGY_KEY = "SMART_MONEY_CONCEPTS";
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
  const requested = normalizeStrategyKey(raw);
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
  return DRY_RUN_DEFAULT_STRATEGY_KEY;
}

function resolveDryRunStrategies(strategies, dryRun, symbol) {
  const list = (Array.isArray(strategies) ? strategies : []).filter(Boolean);
  if (!isDryRunMode(dryRun)) {
    return list.map(key => resolveRuntimeStrategyKey(key, false, symbol));
  }
  const selected = list.map(key => normalizeStrategyKey(String(key).trim().toUpperCase()));
  const valid = selected.filter(key => DRY_RUN_COMPONENT_STRATEGIES.includes(key));
  if (selected.length && !valid.length && selected.some(isRetiredStrategy)) return [];
  return forSymbol(valid.length ? [...new Set(valid)] : DRY_RUN_COMPONENT_STRATEGIES.slice(), symbol);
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
