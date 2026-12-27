// ─────────────────────────────────────────────────────────────────────────────
// realBacktestReport.js — stats reconciliation, equity/stats computation and
// ablation funnel formatting for the server-side backtest.
// Extracted from RealStrategyBacktestService.js.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { strategyRegistry } = require("../../../core/strategy-engine/index");
const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");

const KNOWN_TRADE_TYPE_LEGS = new Set(["Scalping", "Intraday", "Swing"]);

/**
 * Reconcile perTypeStats trade counts (and per-leg NET%) with the post-gate trades
 * array that drives stats/equity. Without this, BacktestEngineBanner shows pre-RAG
 * leg counts (e.g. 30+3+7=40) while stats.totalTrades reflects post-RAG survivors (38).
 */
function _refreshPerTypeStatsFromTrades(perTypeStats, trades, startCapital) {
  const base = perTypeStats && typeof perTypeStats === "object" ? { ...perTypeStats } : {};
  const byType = new Map();

  for (const t of trades || []) {
    const leg = t.component || t.tradeType;
    if (!leg || !KNOWN_TRADE_TYPE_LEGS.has(leg)) continue;
    if (!byType.has(leg)) byType.set(leg, []);
    byType.get(leg).push(t);
  }

  for (const leg of KNOWN_TRADE_TYPE_LEGS) {
    const legTrades = byType.get(leg) || [];
    const prev = base[leg];
    if (!prev && legTrades.length === 0) continue;

    const totalPnl = legTrades.reduce((s, tr) => s + (tr.pnl ?? tr.pnlNet ?? 0), 0);
    const wins = legTrades.filter((tr) => tr.result === "win" || (tr.pnl ?? tr.pnlNet ?? 0) > 0).length;

    base[leg] = {
      ...(prev || {}),
      trades: legTrades.length,
      wins,
      totalReturn: startCapital > 0 ? ((totalPnl / startCapital) * 100).toFixed(2) : "0.00",
      postGate: true,
    };
  }

  return base;
}

/**
 * Compute equity curve + summary stats purely from a (chronological) trades array.
 * Extracted so the Grok Confirm Gate can filter trades and recompute stats identically.
 */
function _computeTripleStats(trades, startCapital) {
  let capital = startCapital;
  const firstDate = trades[0]?.openTime || trades[0]?.date;
  const equity = [{ date: firstDate, value: startCapital }];
  for (const t of trades) {
    capital += t.pnl;
    equity.push({ date: t.closeTime || t.date, value: round2(capital) });
  }

  const wins   = trades.filter(t => t.result === "win");
  const losses = trades.filter(t => t.result === "loss");
  const grossWin  = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));

  let peak = startCapital, mdd = 0, bal = startCapital;
  for (const t of trades) {
    bal  += t.pnl;
    peak  = Math.max(peak, bal);
    mdd   = Math.max(mdd, peak > 0 ? (peak - bal) / peak : 0);
  }

  const rets = trades.map(t => t.pnl);
  const avg  = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const std  = rets.length > 1
    ? Math.sqrt(rets.reduce((s, r) => s + (r - avg) ** 2, 0) / (rets.length - 1))
    : 0;

  return {
    equity,
    stats: {
      totalTrades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length > 0 ? (wins.length / trades.length * 100).toFixed(1) : "0.0",
      totalReturn: ((capital - startCapital) / startCapital * 100).toFixed(2),
      finalCapital: capital.toFixed(2),
      profitFactor: grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? "Inf" : "0.00"),
      avgWin:  wins.length   ? (grossWin  / wins.length).toFixed(2)   : "0.00",
      avgLoss: losses.length ? (grossLoss / losses.length).toFixed(2) : "0.00",
      riskReward: (losses.length && wins.length)
        ? ((grossWin / wins.length) / (grossLoss / losses.length)).toFixed(2)
        : "0.00",
      maxDrawdown: (mdd * 100).toFixed(2),
      sharpe: std > 0 ? ((avg / std) * Math.sqrt(252)).toFixed(2) : "0.00",
      totalFees: trades.reduce((s, t) => s + (t.fee || 0), 0).toFixed(2),
    },
  };
}

function formatExecSection(execAbl) {
  const pct = (n, d) => (d > 0 ? ((n / d) * 100).toFixed(1) : "0.0");
  if (!execAbl) return [];
  // Multi-position engine (AF detectSignalMulti → positions).
  if (Object.prototype.hasOwnProperty.call(execAbl, "signalBars")) {
    return [
      `  ── Execution stage (PASSED signal → opened position) ──`,
      `  - Signals reaching execution : ${execAbl.signalBars}`,
      `  - Daily regime gate : -${execAbl.rejRegimeGate}`,
      `  - Side×Regime gate : -${execAbl.rejSideRegime}`,
      `  - Funding guard (Swing) : -${execAbl.rejFunding}`,
      `  - Position already open : -${execAbl.rejPositionOpen}`,
      `  - Cooldown after loss : -${execAbl.rejCooldown}`,
      `  - Consecutive-loss stop : -${execAbl.rejConsecLoss}`,
      `  - Max trades/day : -${execAbl.rejDailyTrades}`,
      `  - Daily-loss limit : -${execAbl.rejDailyLoss}`,
      `  - ATR range gate : -${execAbl.rejAtrGate} (${pct(execAbl.rejAtrGate, execAbl.signalBars)}% of signals)`,
      `  - SL/TP not finite : -${execAbl.rejSlTp}`,
      `  - Position size <= 0 : -${execAbl.rejSize}`,
      `  - OPENED (positions) : ${execAbl.opened}`,
    ];
  }
  // Single-position engine (strategy.detectSignal → position).
  if (Object.prototype.hasOwnProperty.call(execAbl, "barsEvaluated")) {
    return [
      `  ── Execution stage (signal → opened position) ──`,
      `  - Bars evaluated : ${execAbl.barsEvaluated}`,
      `  - HTF unknown skip : -${execAbl.htfUnknownSkip}`,
      `  - No signal this bar : -${execAbl.signalNull}`,
      `  - HTF direction block : -${execAbl.htfDirBlock}`,
      `  - HTF ADX gate : -${execAbl.adxHTFGate ?? 0}`,
      `  - Cooldown after loss : -${execAbl.cooldownBlock}`,
      `  - Consecutive-loss stop : -${execAbl.consecLossBlock}`,
      `  - Max trades/day : -${execAbl.maxTradesBlock}`,
      `  - Daily-loss limit : -${execAbl.dailyLossBlock}`,
      `  - ATR range gate : -${execAbl.atrGateBlock} (${pct(execAbl.atrGateBlock, execAbl.barsEvaluated)}% of bars)`,
      `  - validateEntry block : -${execAbl.validateBlock}`,
      `  - OPENED (positions) : ${execAbl.opened}`,
    ];
  }
  return [];
}

function normalizeFunnelLabel(label) {
  const raw = String(label || "").trim();
  const noNumber = raw.replace(/^\d+[a-z]?\.\s*/, "");
  const noArrow = noNumber.replace(/^->\s*/, "");
  const noEquals = noArrow.replace(/^=\s*/, "");
  return noEquals.trim();
}

function formatScalpingFunnel(a, execAbl, headerLine) {
  const pct = (n, d) => (d > 0 ? ((n / d) * 100).toFixed(1) : "0.0");
  const lines = [headerLine];
  if (a) {
    lines.push(
      `  - Raw setups (FVG+mitigation) : ${a.seqCandidate}`,
      `  - Rejection-wick gate : -${a.rejByRejection} (${pct(a.rejByRejection, a.seqCandidate)}% of setups)`,
      `  - OB/FVG retest gate : -${a.rejByObRetest} (${pct(a.rejByObRetest, a.seqCandidate)}% of setups)`,
      `  - Signals after rejection : ${a.seqSignal}`,
      `  - Regime hard-block : -${a.rejByRegime} (${pct(a.rejByRegime, a.seqSignal)}% of signals)`,
      `  - 5m CHoCH validation : -${a.rejByChoch}`,
      `  - UTC session filter : -${a.rejBySession ?? 0}`,
      `  - Confidence floor : -${a.rejByConf}`,
      `  - PASSED (tradeable signals) : ${a.passed}`,
    );
  }
  lines.push(...formatExecSection(execAbl));
  return lines.join("\n");
}

/**
 * Resolve the ACTIVE ablation strategy/component key for a job. Umbrella keys
 * (SMART_MONEY_CONCEPTS/TREND_FOLLOWING/MEAN_REVERSION/BREAKOUT_RETEST/ADAPTIVE_FUSION)
 * resolve to the active racer (config afActiveRacers/tsActiveRacers/… → highest-priority
 * present, default primary). Component keys (WYCKOFF, MARKET_STRUCTURE, ICT_STYLE_TRADING, …)
 * resolve to themselves. Generalizes the SMC-only smcAblationApplies() so EVERY
 * strategy surfaces its OWN funnel.
 * @returns {string|null} canonical component key, or null when unknown
 */
function resolveAblationStrategyKey(strategyKey, config = {}) {
  const strat = strategyRegistry.get(strategyKey);
  if (!strat || typeof strat.getComponentKeys !== "function") {
    return normalizeStrategyKey(strategyKey) || strategyKey || null;
  }
  const compKeys = strat.getComponentKeys();
  const upper = String(strategyKey || "").toUpperCase();
  // Direct NON-primary component selection wins (e.g. WYCKOFF, LIQUIDATION_SQUEEZE).
  if (compKeys.includes(upper) && upper !== compKeys[0]) return upper;
  // Umbrella key → resolve active racers → highest-priority present.
  let active = null;
  if (typeof strat._resolveActiveRacers === "function") {
    try { active = strat._resolveActiveRacers(config); } catch { active = null; }
  }
  if (active && active.size) {
    for (const k of compKeys) if (active.has(k)) return k;
    const first = [...active][0];
    if (first) return first;
  }
  return compKeys[0] || null;
}

/** Ordered ablation schema for a resolved component key (via registry → umbrella → component). */
function getAblationSchemaFor(componentKey) {
  const strat = strategyRegistry.get(componentKey);
  if (!strat || typeof strat.getAblationSchema !== "function") return null;
  try { return strat.getAblationSchema(componentKey); } catch { return null; }
}

/**
 * Strategy-dispatching funnel formatter. `componentKey` is the ALREADY-RESOLVED
 * active component (see resolveAblationStrategyKey). SMC keeps its bespoke,
 * byte-stable formatter; every other strategy renders from its ordered schema.
 * The shared execution-stage section is appended for all.
 */
function formatStrategyFunnel(componentKey, abl, execAbl, headerLine) {
  if (componentKey === "SMART_MONEY_CONCEPTS") {
    return formatScalpingFunnel(abl, execAbl, headerLine);
  }
  const schema = getAblationSchemaFor(componentKey);
  const lines = [headerLine];
  if (abl && Array.isArray(schema) && schema.length) {
    for (const step of schema) lines.push(`  - ${normalizeFunnelLabel(step.label)} : ${abl[step.key] ?? 0}`);
  } else if (abl) {
    for (const [k, v] of Object.entries(abl)) lines.push(`  - ${normalizeFunnelLabel(k)} : ${v}`);
  }
  lines.push(...formatExecSection(execAbl));
  return lines.join("\n");
}

/**
 * Whether the SMC "Scalping filter funnel" ablation should be emitted/attributed
 * for this job. SSOT for the 3 funnel print sites (server job, via-api CLI, inline
 * logger) so attribution is consistent across ablation + backtest + dry-run.
 *
 * The AF umbrella shares ONE SMC component instance across all racers: its
 * detectSignalMulti runs SMC's sequence EVERY bar as a side-effect (incrementing
 * SMC ablation counters) and getAblation() ALWAYS delegates to SMC — even when the
 * active racer is WYCKOFF/VSA only. So the counters are real SMC numbers but would
 * be wrongly attributed to a non-SMC racer. Gate on SMC actually racing:
 *   - non SMC/AF-umbrella keys (incl. WYCKOFF / VOLUME_SPREAD_ANALYSIS) → never
 *   - SMC/AF key whose explicit racer/voter set EXCLUDES SMC → no. This closes the
 *     FE edge case where WYCKOFF is collapsed into strategy_key
 *     "SMART_MONEY_CONCEPTS" with afActiveRacers/afActiveVoters: ["WYCKOFF"].
 *   - otherwise (SMC present, or default all-racers) → yes
 *
 * @param {string} strategyKey  canonical strategy key
 * @param {object} [config]     merged job config (afActiveRacers/afActiveVoters/…)
 * @returns {boolean}
 */
function smcAblationApplies(strategyKey, config = {}) {
  if (strategyKey !== "SMART_MONEY_CONCEPTS" && strategyKey !== "ADAPTIVE_FUSION") return false;
  const raw = config?.afActiveRacers || config?.afActiveVoters
    || config?.selectedComponents || config?.activeStrategyComponents || null;
  if (!Array.isArray(raw) || raw.length === 0) return true; // default: all racers → SMC active
  return raw.some((c) => {
    const u = String(c || "").toUpperCase();
    return u === "SMC" || normalizeStrategyKey(u) === "SMART_MONEY_CONCEPTS";
  });
}

/**
 * Run SMART_MONEY_CONCEPTS triple-timeframe backtest:
 * Each trade type (Scalping/Intraday/Swing) runs on its own candle set independently.
 * Results are merged and sorted by open time.
 *
 * @param {Object} opts
 * @param {{ Scalping: Array, Intraday: Array, Swing: Array }} opts.entryCandles - candles per type
 * @param {{ Scalping: Array, Intraday: Array, Swing: Array }} opts.htfCandles   - HTF candles per type
 * @param {string}  opts.strategyKey
 * @param {number}  opts.capital
 * @param {Object}  [opts.config]
 * @param {boolean} [opts.enableFees]
 * @param {boolean} [opts.enableSlippage]
 * @param {boolean} [opts.grokGate]     - post-hoc Grok Confirm Gate over produced trades
 * @param {string}  [opts.userId]
 * @param {string}  [opts.symbol]
 * @param {Function}[opts.grokConfirmFn]- injectable confirm fn (tests)
 * @param {Function}[opts.onGrokProgress]
 */

function round2(v) { return Math.round(v * 100) / 100; }

function buildStats(trades, startCapital, endCapital) {
  const wins = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const totalFees = trades.reduce((s, t) => s + (t.fee || 0), 0);
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;

  // Max drawdown from realized equity curve
  let peak = startCapital, bal = startCapital, mdd = 0;
  for (const t of trades) {
    bal += t.pnl;
    peak = Math.max(peak, bal);
    mdd = Math.max(mdd, peak > 0 ? (peak - bal) / peak : 0);
  }

  // Sharpe on per-trade returns (annualized, matches FE convention sqrt(252))
  const rets = trades.map(t => t.pnl);
  const avg = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const std = rets.length > 1
    ? Math.sqrt(rets.reduce((s, r) => s + (r - avg) ** 2, 0) / (rets.length - 1))
    : 0;

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length * 100).toFixed(1) : "0.0",
    totalReturn: ((endCapital - startCapital) / startCapital * 100).toFixed(2),
    finalCapital: endCapital.toFixed(2),
    profitFactor: grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? "Inf" : "0.00"),
    avgWin: avgWin.toFixed(2),
    avgLoss: avgLoss.toFixed(2),
    riskReward: avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : "0.00",
    maxDrawdown: (mdd * 100).toFixed(2),
    sharpe: std > 0 ? ((avg / std) * Math.sqrt(252)).toFixed(2) : "0.00",
    totalFees: totalFees.toFixed(2),
  };
}

module.exports = {
  _refreshPerTypeStatsFromTrades,
  _computeTripleStats,
  formatScalpingFunnel,
  formatStrategyFunnel,
  formatExecSection,
  resolveAblationStrategyKey,
  getAblationSchemaFor,
  smcAblationApplies,
  round2,
  buildStats,
};
