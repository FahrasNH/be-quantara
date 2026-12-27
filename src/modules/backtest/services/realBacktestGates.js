// ─────────────────────────────────────────────────────────────────────────────
// realBacktestGates.js — post-hoc Grok Confirm Gate + RAG/ML gate for the
// server-side backtest. Extracted from RealStrategyBacktestService.js.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");
const { resolveRagStrategyFilterKeys: resolveRagFilterKeysForKey } = require("../../../config/strategies");

// SMART_MONEY_CONCEPTS ingress normalizes to ADAPTIVE_FUSION for Grok prompt/validation.
const GROK_KEY_ALIAS = {
  SMART_MONEY_CONCEPTS: "ADAPTIVE_FUSION",
};

/**
 * Post-hoc Grok Confirm Gate for the real (triple-TF) engine.
 * Each produced trade's ENTRY is sent to Grok; rejected entries are dropped, then
 * stats are recomputed over the survivors. Fail-open: any Grok error keeps the trade
 * (a backtest must never break because the AI is slow/unavailable).
 *
 * @param {Array}  trades          chronological trades from the engine
 * @param {Object} ctx
 * @param {string} ctx.strategyKey
 * @param {string} [ctx.symbol]
 * @param {string} [ctx.userId]
 * @param {Function} [ctx.grokConfirmFn] injectable `(signals) => Promise<{decisions,stats}>` (for tests)
 * @param {Function} [ctx.onGrokProgress]
 * @returns {Promise<{trades:Array, rejected:number, logs:Array, stats:Object}>}
 */
async function _applyGrokGate(trades, ctx = {}) {
  const grokKey = GROK_KEY_ALIAS[ctx.strategyKey] || ctx.strategyKey;

  // Map each trade → the signal shape the Grok batch processor expects.
  const signals = trades.map((t, idx) => ({
    id: idx,
    side: t.side,
    price: t.entry,
    entry: t.entry,
    atr: t.atr,
    sl: t.sl,
    tp: t.tp,
    rsi: t.entryRsi ?? undefined,
    htfTrend: t.htfTrend ?? undefined,
    confidence: t.confidence ?? undefined,
    signalReason: `${t.tradeType || t.component} real-engine entry`,
  }));

  const confirmFn = ctx.grokConfirmFn || (async (sigs) => {
    // Lazy require avoids a load-time cycle (batch → GrokConfirmService → config).
    const GrokConfirmBatchProcessor = require("../../research/services/GrokConfirmBatchProcessor");
    return GrokConfirmBatchProcessor.processBatch({
      userId: ctx.userId,
      strategyKey: grokKey,
      symbol: ctx.symbol || "BACKTEST",
      signals: sigs,
      onProgress: ctx.onGrokProgress,
    });
  });

  let decisions = {};
  try {
    const res = await confirmFn(signals);
    decisions = res?.decisions || {};
  } catch (err) {
    // Fail-open: keep every trade, surface the reason in a single log entry.
    return {
      trades,
      rejected: 0,
      logs: [{ error: true, message: `Grok gate failed (fail-open): ${err.message}` }],
      stats: { total: trades.length, approved: trades.length, rejected: 0, apiCalls: 0, failOpen: true },
    };
  }

  const kept = [];
  const logs = [];
  let approved = 0, rejected = 0;
  trades.forEach((t, idx) => {
    const d = decisions[String(idx)];
    // No decision (e.g. seeded/skipped) → fail-open keep.
    const isApproved = d ? Boolean(d.approved) : true;
    logs.push({
      time: new Date(t.openTime || t.date).getTime() || idx,
      symbol: ctx.symbol || "BACKTEST",
      side: t.side,
      tradeType: t.tradeType || t.component,
      approved: isApproved,
      confidence: d?.confidence ?? t.confidence ?? null,
      reason: d?.reason ?? (d ? null : "no-decision (kept)"),
    });
    if (isApproved) { kept.push(t); approved += 1; }
    else rejected += 1;
  });

  return {
    trades: kept,
    rejected,
    logs,
    stats: { total: trades.length, approved, rejected, apiCalls: approved + rejected },
  };
}

const RAG_CONSERVATIVE_DISCOUNT = 0.9;
const RAG_APPROVE_THRESHOLD = parseFloat(process.env.RAG_APPROVE_THRESHOLD || "0.4");
/** Minimum similar-trade outcomes before RAG score affects gate (fail-open below threshold). */
const RAG_MIN_SUPPORT = Math.max(1, parseInt(process.env.RAG_MIN_SUPPORT || "10", 10) || 10);
/** Pseudo-count per class for Beta shrinkage toward 0.5 (0 = disabled). */
const RAG_BAYESIAN_PRIOR = Math.max(0, parseFloat(process.env.RAG_BAYESIAN_PRIOR || "0") || 0);
/** When true, persist backtest trade embeddings after RAG gate (can leak future outcomes into reruns). Default off. */
const RAG_SEED_AFTER_BACKTEST = process.env.RAG_SEED_AFTER_BACKTEST === "true";
/**
 * Weight of the WinPredictor (LGB) score when blending with retrieval evidence.
 * 0 = decide on retrieved neighbour outcomes alone — use this to isolate whether
 * mass rejections come from the model or from retrieval. 1 = model alone, which
 * defeats the "never reject on ML alone" rule, so only set it for experiments.
 * Applies only when BOTH scores exist; the lgb-only path stays fail-open either way.
 */
const RAG_LGB_WEIGHT = (() => {
  const raw = parseFloat(process.env.RAG_LGB_WEIGHT ?? "0.5");
  return Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
})();

/**
 * Resolve strategyKey filter for RAG retrieval — per-trade component wins over umbrella ctx.
 * @returns {string|string[]|null}
 */
function _resolveRagStrategyFilterKeys(trade, ctx = {}) {
  const tradeRaw = trade?.strategyKey ?? trade?.winningComponent ?? null;
  if (tradeRaw) {
    return normalizeStrategyKey(String(tradeRaw).toUpperCase());
  }

  const ctxRaw = String(ctx.strategyKey || "").toUpperCase();
  if (!ctxRaw) return null;

  const keys = resolveRagFilterKeysForKey(ctxRaw);
  if (keys.length === 0) return null;
  if (keys.length === 1) return keys[0];
  return keys;
}

function _primaryRagStrategyKey(filterKeys) {
  if (Array.isArray(filterKeys)) return filterKeys[0] || null;
  return filterKeys || null;
}

function _ragScoreFromOutcomes(outcomes) {
  if (!outcomes || outcomes.length < RAG_MIN_SUPPORT) return null;
  const wins = outcomes.filter((o) => o === "win").length;
  if (RAG_BAYESIAN_PRIOR > 0) {
    return (wins + RAG_BAYESIAN_PRIOR) / (outcomes.length + 2 * RAG_BAYESIAN_PRIOR);
  }
  return wins / outcomes.length;
}

/** Resolve win/loss from TradeEmbedding metadata (outcome field or pnlPct fallback). */
function _resolveSimilarOutcome(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  const o = metadata.outcome;
  if (o === "win" || o === "loss") return o;
  const pnl = metadata.pnlPct ?? metadata.pnl ?? metadata.pnlNet;
  if (typeof pnl === "number" && Number.isFinite(pnl)) {
    if (pnl > 0) return "win";
    if (pnl < 0) return "loss";
  }
  return null;
}

let _ragGateDeps = null;
function getRagGateDeps() {
  if (_ragGateDeps) return _ragGateDeps;
  try {
    const FeatureEngineer = require("../../ml/domain/FeatureEngineer");
    const WinPredictor    = require("../../ml/domain/WinPredictor");
    const VectorStore     = require("../../../infrastructure/db/VectorStore");
    const { _pool }       = require("../../../infrastructure/db/database");
    const fe = new FeatureEngineer();
    const wp = new WinPredictor();
    wp.load().catch(() => {});
    _ragGateDeps = { fe, wp, vs: new VectorStore(_pool) };
  } catch (err) {
    console.warn("[Backtest] RAG gate deps unavailable:", err.message);
  }
  return _ragGateDeps;
}

function _applyConservativeDiscount(score) {
  if (!Number.isFinite(score)) return 0.5;
  if (score > 0.5) return 0.5 + (score - 0.5) * RAG_CONSERVATIVE_DISCOUNT;
  return score;
}

/** Best-effort: persist backtest trades with outcome metadata for future RAG similarity. */
async function _seedBacktestTradeEmbeddings(trades, ctx, deps) {
  if (!deps?.vs || !deps?.fe || !Array.isArray(trades) || trades.length === 0) return 0;
  try {
    const available = await deps.vs.checkAvailability();
    if (!available) return 0;
  } catch {
    return 0;
  }

  const batch = [];
  for (const t of trades) {
    const pnl = t.pnl ?? t.pnlNet ?? 0;
    const outcome = pnl > 0 ? "win" : pnl < 0 ? "loss" : null;
    if (!outcome) continue;
    const tradeId = t.id || t.tradeId || `bt-${ctx.strategyKey}-${t.openTime || t.date}`;
    const entryContext = t.entryContext || {
      rsi: t.entryRsi,
      side: t.side,
      confidence: t.confidence,
      regime: t.regime || t.marketCond,
    };
    const ragStrategyKeys = _resolveRagStrategyFilterKeys(t, ctx);
    const metadataStrategyKey = _primaryRagStrategyKey(ragStrategyKeys) || ctx.strategyKey;
    try {
      const features = deps.fe.buildFeatureVector(entryContext, {
        strategyKey: metadataStrategyKey,
        symbol: ctx.symbol || t.symbol,
        side: t.side,
      });
      batch.push({
        tradeId: String(tradeId),
        vector: features,
        metadata: {
          strategyKey: metadataStrategyKey,
          symbol: ctx.symbol || t.symbol,
          side: t.side,
          regime: entryContext.regime || t.regime || t.marketCond,
          outcome,
          pnlPct: typeof t.pnlPct === "number" ? t.pnlPct : pnl,
          timestamp: new Date(t.openTime || t.date || Date.now()).toISOString(),
          source: "backtest",
        },
      });
    } catch { /* skip bad row */ }
  }

  if (batch.length === 0) return 0;
  try {
    await deps.vs.batchUpsert(batch);
    return batch.length;
  } catch (err) {
    console.warn("[Backtest] RAG embedding seed failed:", err.message);
    return 0;
  }
}

/**
 * Post-hoc RAG / ML gate over produced backtest trades (mirrors Grok gate pattern).
 * Uses WinPredictor + time-aware pgvector similarity; fail-open when ML unavailable.
 *
 * @param {Array}  trades
 * @param {Object} ctx — { strategyKey, symbol, onRagProgress }
 */
async function _applyRagGate(trades, ctx = {}, opts = {}) {
  const deps = opts.deps || getRagGateDeps();
  // opts.lgbWeight lets tests exercise the blend without reloading the module.
  const lgbWeight = Number.isFinite(opts.lgbWeight)
    ? Math.min(1, Math.max(0, opts.lgbWeight))
    : RAG_LGB_WEIGHT;
  if (!deps) {
    return {
      trades,
      rejected: 0,
      logs: [{ error: true, message: "RAG gate unavailable (fail-open)" }],
      stats: {
        total: trades.length,
        approved: trades.length,
        rejected: 0,
        skipped: trades.length,
        avgScore: null,
        failOpen: true,
        ineffective: true,
        message: "RAG gate deps unavailable — results match baseline (fail-open)",
      },
    };
  }

  const { fe, wp, vs } = deps;
  // Ensure model load has settled (getRagGateDeps fires load() without awaiting).
  await wp.load().catch(() => {});
  const hasModel = !!wp.model;
  // Pre-check: no model and empty/unavailable vector store → still run fail-open
  // path so ragStats are honest (skipped/failOpen/ineffective), without inventing filters.
  let vectorLikelyEmpty;
  try {
    const available = await vs.checkAvailability();
    if (!available) {
      vectorLikelyEmpty = true;
    } else {
      const cnt = await vs.count().catch(() => 0);
      vectorLikelyEmpty = cnt < 1;
    }
  } catch {
    vectorLikelyEmpty = true;
  }

  let embeddingCount = 0;
  let tsEmbeddingCounts = {};
  try {
    embeddingCount = await vs.count().catch(() => 0);
    if (embeddingCount > 0) {
      const { _pool } = require("../../../infrastructure/db/database");
      for (const k of ["TREND_FOLLOWING", "MARKET_STRUCTURE", "AUCTION_MARKET_THEORY"]) {
        const r = await _pool.query(
          `SELECT COUNT(*)::int AS n FROM "TradeEmbedding" WHERE metadata->>'strategyKey' = $1`,
          [k]
        ).catch(() => ({ rows: [{ n: 0 }] }));
        tsEmbeddingCounts[k] = r.rows?.[0]?.n ?? 0;
      }
    }
  } catch { /* ignore */ }

  const ctxFilterKeys = _resolveRagStrategyFilterKeys({}, ctx);

  const sorted = [...trades].sort((a, b) => new Date(a.openTime || a.date) - new Date(b.openTime || b.date));
  const sampleTradeLogs = [];
  const kept = [];
  const logs = [];
  let approved = 0;
  let rejected = 0;
  let skipped = 0;
  let scoreSum = 0;
  let scoreCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i];
    const tradeTime = new Date(t.openTime || t.date || Date.now());
    const entryContext = t.entryContext || {
      rsi: t.entryRsi,
      side: t.side,
      confidence: t.confidence,
      regime: t.regime || t.marketCond,
    };
    const ragStrategyKeys = _resolveRagStrategyFilterKeys(t, ctx);
    const tradeMetadata = {
      strategyKey: _primaryRagStrategyKey(ragStrategyKeys),
      symbol: ctx.symbol || t.symbol,
      side: t.side,
    };

    let lgbScore = null;
    let ragScore = null;
    let neighborCount = 0;
    let outcomeCount = 0;

    let featureError = null;
    let similarError = null;
    try {
      const features = fe.buildFeatureVector(entryContext, tradeMetadata);
      if (wp.model) lgbScore = wp.predict(features).pWin;
    } catch (err) {
      featureError = err?.message || String(err);
    }

    try {
      const features = fe.buildFeatureVector(entryContext, tradeMetadata);
      const similar = await vs.findSimilar(features, 20, {
        symbol: tradeMetadata.symbol,
        strategyKey: ragStrategyKeys,
        beforeDate: tradeTime.toISOString(),
      });
      neighborCount = similar.length;
      if (similar.length > 0) {
        const outcomes = similar.map((s) => _resolveSimilarOutcome(s.metadata)).filter(Boolean);
        outcomeCount = outcomes.length;
        ragScore = _ragScoreFromOutcomes(outcomes);
      }
    } catch (err) {
      similarError = err?.message || String(err);
    }

    if (i === 0 || i === Math.floor(sorted.length / 2) || i === sorted.length - 1) {
      sampleTradeLogs.push({
        idx: i,
        tradeStrategyKey: t.strategyKey,
        winningComponent: t.winningComponent,
        ragStrategyKeys,
        neighborCount,
        outcomeCount,
        lgbScore,
        ragScore,
        featureError,
        similarError,
        tradeTime: tradeTime.toISOString(),
      });
    }

    let rawScore;
    if (lgbScore !== null && ragScore !== null) {
      rawScore = lgbWeight * lgbScore + (1 - lgbWeight) * ragScore;
    }
    else if (ragScore !== null) rawScore = ragScore;
    else if (lgbScore !== null) {
      // LGB-only without RAG evidence — fail-open (RAG gate must not reject on ML alone)
      kept.push(t);
      approved += 1;
      skipped += 1;
      logs.push({
        time: tradeTime.getTime(),
        symbol: ctx.symbol,
        side: t.side,
        approved: true,
        reason: "lgb-only-no-rag-evidence (kept)",
        ragScore: null,
        lgbScore,
        neighborCount,
        outcomeCount,
      });
      if (ctx.onRagProgress) ctx.onRagProgress(i + 1, sorted.length);
      continue;
    } else {
      kept.push(t);
      approved += 1;
      skipped += 1;
      logs.push({
        time: tradeTime.getTime(),
        symbol: ctx.symbol,
        side: t.side,
        approved: true,
        reason: outcomeCount > 0 && outcomeCount < RAG_MIN_SUPPORT
          ? `insufficient-rag-support (${outcomeCount}<${RAG_MIN_SUPPORT}, kept)`
          : "no-ml-signal (kept)",
        ragScore: null,
        lgbScore: null,
        neighborCount,
        outcomeCount,
      });
      if (ctx.onRagProgress) ctx.onRagProgress(i + 1, sorted.length);
      continue;
    }

    const adjusted = _applyConservativeDiscount(rawScore);
    scoreSum += adjusted;
    scoreCount += 1;
    const isApproved = adjusted >= RAG_APPROVE_THRESHOLD;

    logs.push({
      time: tradeTime.getTime(),
      symbol: ctx.symbol,
      side: t.side,
      approved: isApproved,
      adjustedScore: adjusted,
      ragScore,
      lgbScore,
      neighborCount,
      outcomeCount,
      reason: isApproved ? "score >= threshold" : "score below threshold",
    });

    if (isApproved) { kept.push(t); approved += 1; }
    else rejected += 1;

    if (ctx.onRagProgress) ctx.onRagProgress(i + 1, sorted.length);
  }

  // Fail-open visibility: every trade skipped with 0 scores → ON == OFF metrics.
  const allSkippedNoScores =
    trades.length > 0 && skipped === trades.length && scoreCount === 0 && rejected === 0;
  const depsIneffective = !hasModel && vectorLikelyEmpty;
  const ineffective = allSkippedNoScores || depsIneffective;
  const failOpen = allSkippedNoScores || depsIneffective;

  const stats = {
    total: trades.length,
    approved,
    rejected,
    skipped,
    avgScore: scoreCount > 0 ? scoreSum / scoreCount : null,
    failOpen,
    diag: {
      hasModel,
      lgbWeight,
      approveThreshold: RAG_APPROVE_THRESHOLD,
      minSupport: RAG_MIN_SUPPORT,
      embeddingCount,
      tsEmbeddingCounts,
      ctxFilterKeys,
      sampleTradeLogs,
    },
  };
  if (ineffective) {
    stats.ineffective = true;
    stats.message = !hasModel && vectorLikelyEmpty
      ? "No WinPredictor model and empty TradeEmbedding store — RAG ON matches baseline (fail-open)"
      : "All entries had no ML signal (kept) — RAG ON matches baseline; train a model or seed embeddings";
  }

  // Optional: seed embeddings from backtest trades (disabled by default to avoid look-ahead on reruns).
  if (RAG_SEED_AFTER_BACKTEST) {
    const seeded = await _seedBacktestTradeEmbeddings(trades, ctx, deps).catch(() => 0);
    if (seeded > 0) stats.embeddingsSeeded = seeded;
  }

  return {
    trades: kept,
    rejected,
    logs,
    stats,
  };
}

/**
 * Build the Scalping "filter funnel" text — SSOT so the server job, the
 * dataset-expand CLI and the inline logger all render an IDENTICAL breakdown.
 *
 * Two sections:
 *  A) STRATEGY gates (from SmartMoneyConceptsStrategy._ablation `a`) — now also
 *     surfaces the previously-hidden OB-retest gate so the setups→signals math
 *     is fully transparent.
 *  B) EXECUTION gates (from _runMultiPositionBacktest `execAbl`) — turns
 *     "N passed → 0 trades" into a precise per-gate breakdown of the loop that
 *     was previously a blind spot (signal fired vs. position opened).
 *
 * @param {Object}  a       strategy ablation counters (may be null)
 * @param {Object}  execAbl execution-stage counters (may be null)
 * @param {string}  headerLine  first line, e.g. "Scalping filter funnel (via-api, 0 trades):"
 * @returns {string}
 */
/**
 * Shared EXECUTION-stage section for the funnel. Handles BOTH engine shapes:
 *  - multi-position engine (AF): `execAbl.signalBars` + rejBy* counters
 *  - single-position engine (TS/MD/BS): the `diag` object (`barsEvaluated` + *Block)
 * so every strategy — not only SMC — gets an execution funnel.
 * @returns {string[]} lines (empty when execAbl is null/unknown-shape)
 */

module.exports = {
  _applyGrokGate,
  _applyRagGate,
  _resolveRagStrategyFilterKeys,
  _ragScoreFromOutcomes,
  RAG_MIN_SUPPORT,
};
