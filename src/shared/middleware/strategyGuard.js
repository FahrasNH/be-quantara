// API boundary. Also enforce the resolved mode in the engine and resume path.
"use strict";

const { ingressNormalizeStrategyKey, isRetiredStrategy, isPortfolioStrategy } = require("../../config/strategyKeyNormalizer");
const { isDryRunMode } = require("../../config/dryRunNewsStrategy");

const DRY_RUN_ONLY_STRATEGIES = new Set(["AF_BOS_DISPLACEMENT", "TREND_SURGE", "MEAN_REVERSION", "BREAKOUT_STORM", "GROK_NEWS_TRADING"]);

function strategyProblem(strategy, dryRun, symbol) {
  if (!strategy) return null;
  const key = ingressNormalizeStrategyKey(strategy);
  if (isRetiredStrategy(key)) {
    return { code: "STRATEGY_RETIRED", message: "Strategi ini sudah dihapus.", strategy };
  }
  if (DRY_RUN_ONLY_STRATEGIES.has(key) && !isDryRunMode(dryRun)) {
    return { code: "STRATEGY_DRYRUN_ONLY", message: key + " hanya tersedia untuk Dry Run.", strategy };
  }
  if (isPortfolioStrategy(key) && symbol && String(symbol).toUpperCase() !== "BTCUSDT") {
    return { code: "STRATEGY_SYMBOL", message: key + " hanya mendukung BTCUSDT.", strategy };
  }
  return null;
}

function strategyGuard(req, res, next) {
  const problem = strategyProblem(req.body?.strategyKey ?? req.body?.strategy, req.body?.dryRun,
    req.params?.symbol || req.body?.symbol);
  if (problem) return res.status(403).json({ ok: false, statusCode: 403, ...problem });
  next();
}

module.exports = { strategyGuard, strategyProblem, DRY_RUN_ONLY_STRATEGIES };
