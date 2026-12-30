"use strict";

/**
 * Dry-run execution policy.
 *
 * Dry-run normally runs the full component pool for observation. Keep this
 * policy in one small module so every ingress path (route, resume, coordinator,
 * and engine) agrees on the same strategy list.
 */

const { assertBotStrategySupported } = require("./strategyKeyNormalizer");
const { getAllDryRunComponentPool } = require("./strategies");

const DRY_RUN_NEWS_STRATEGY_KEY = "GROK_NEWS_TRADING";
const DRY_RUN_DEFAULT_STRATEGY_KEY = "SMART_MONEY_CONCEPTS";
const DRY_RUN_COMPONENT_STRATEGIES = Object.freeze(getAllDryRunComponentPool());

function isDryRunMode(value) {
  return value !== false && value !== "false" && value !== 0;
}

function resolveRuntimeStrategyKey(strategyKey, dryRun) {
  const requested = String(strategyKey || DRY_RUN_DEFAULT_STRATEGY_KEY).toUpperCase();
  assertBotStrategySupported(requested);
  if (!isDryRunMode(dryRun)) return requested;
  if (requested === DRY_RUN_NEWS_STRATEGY_KEY || DRY_RUN_COMPONENT_STRATEGIES.includes(requested)) {
    return requested;
  }
  return DRY_RUN_DEFAULT_STRATEGY_KEY;
}

function resolveDryRunStrategies(strategies, dryRun) {
  // An obsolete saved bot must never fall through to the default pool.
  if (Array.isArray(strategies)) strategies.forEach(assertBotStrategySupported);
  if (isDryRunMode(dryRun)) {
    const technical = (Array.isArray(strategies) ? strategies : [])
      .map((key) => String(key || "").toUpperCase())
      .filter((key, index, list) => (
        DRY_RUN_COMPONENT_STRATEGIES.includes(key) && list.indexOf(key) === index
      ));
    return technical.length ? technical : DRY_RUN_COMPONENT_STRATEGIES.slice();
  }
  return (Array.isArray(strategies) ? strategies : [])
    .map((key) => String(key || "").toUpperCase())
    .filter(Boolean);
}

function isDryRunNewsStrategy(strategyKey) {
  return String(strategyKey || "").toUpperCase() === DRY_RUN_NEWS_STRATEGY_KEY;
}

module.exports = {
  DRY_RUN_NEWS_STRATEGY_KEY,
  DRY_RUN_DEFAULT_STRATEGY_KEY,
  DRY_RUN_COMPONENT_STRATEGIES,
  isDryRunMode,
  resolveRuntimeStrategyKey,
  resolveDryRunStrategies,
  isDryRunNewsStrategy,
};
