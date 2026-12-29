/**
 * RealStrategyBacktestService.js — Server-side 1:1 backtest engine.
 *
 * Replays historical candles through the REAL strategy classes
 * (AdaptiveFusionStrategy.detectSignal / calculateRiskConfig) + the REAL HTF
 * trend filter (detectHTFTrend) + the REAL risk gates, mirroring the decision
 * path of AdaptiveStrategyEngine._tick() / BotEngine._checkRiskGates().
 *
 * WHY: the legacy backtest ran a SIMPLIFIED re-implementation in the browser
 * (fe/src/engine/strategyBacktest.js) that drifted from live — different voting
 * logic, only an HTF *strength* gate (no directional block), flat SL/TP (not
 * component-aware), an EMA-reversal "Signal" exit that live does NOT have, and
 * single-timeframe (no 15m-entry + 1h-HTF layering). This engine removes that
 * drift by calling the same code live uses.
 *
 * Intentionally EXCLUDED (live-execution concerns, not strategy decisions —
 * they don't change which trades the strategy takes):
 *   - live ticker price / stale-signal guard (backtest fills at candle close)
 *   - signal idempotency cache (only matters for the 15-min live tick cache)
 *   - group coordinator / cross-bot account gates
 *   - exchange min-lot / margin-budget feasibility
 *
 * Exit model mirrors live AF: SL or TP only (intrabar high/low, SL checked
 * first = conservative). No opposite-signal exit.
 */

const fs = require("fs");
const path = require("path");
const { calcIndicators, detectHTFTrend, calcEMA, calcATR, calcRSI, calcSMA, calcADX, calcDonchian } = require("../../../core/analytics-engine/indicators");
const { buildTrendFollowingMtfContext, intervalToMs } = require("../../../core/strategy-engine/ts/trendFollowingMtf");
const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");


// ── Extracted helpers (realBacktestSupport / Gates / Report) ───────────────
const {
  htfTrendAtIndex,
  htfStrengthAtIndex,
  TRADE_LEG_NAMES,
  resolvePositionTradeLeg,
  scalarIndicator,
  isMRKey,
  isBRKey,
  isTFKey,
  isSmcKey,
  isSaKey,
  alignBenchmarkCloses,
  mergeTypeOverrides,
  mergeBacktestCfg,
  resolveEffectiveTpMode,
  getExplicitTpMode,
  _normalizeAfRacerKeys,
  _resolveAfActiveRacers,
  _isVsaOnlyJob,
  _isWyckoffOnlyJob,
  _afRacersIncludeVsa,
  resolveBacktestStrategyDefaults,
  resolveMdCombination,
  resolveBsCombination,
  resolveTsCombination,
  resolveTsLayerFlags,
  resolveStrategyDisplayName,
  resolveTradeDisplayName,
  extractBsBrEnrichment,
  resolveWinningComponentKey,
  resolveEnrichedSignalMeta,
  definedEnrichmentOnly,
  extractStrategyMlEnrichment,
  FEE_RATE_PER_SIDE,
  DEFAULT_SLIPPAGE,
  FUNDING_RATE_8H,
  resolveFeeModel,
  estimateFundingCost,
  buildHtfIndexPointer,
  isoOf,
  withBacktestEntryContext,
} = require("./realBacktestSupport");
const {
  _applyGrokGate,
  _applyRagGate,
  _resolveRagStrategyFilterKeys,
  _ragScoreFromOutcomes,
  RAG_MIN_SUPPORT,
} = require("./realBacktestGates");
const {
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
} = require("./realBacktestReport");

const {
  extractTsVpEnrichment,
  extractTsTfEnrichment,
  extractTsMsEnrichment,
  extractMdMrEnrichment,
  extractMdSdEnrichment,
  extractMdSaEnrichment,
  extractBsIctEnrichment,
  extractBsLsEnrichment,
  extractAfVsaEnrichment,
  extractAfWyckoffEnrichment,
  ALL_ML_ENRICH_KEYS,
} = require("../../../shared/csv/strategyMlEnrichment");
const { strategyRegistry } = require("../../../core/strategy-engine/index");
const { meanReversionRegimeFilter } = require("../../../core/signal-engine/htfRegimeFilter");
const { computeStatisticalArbitrageZ } = require("../../../core/strategy-engine/md/statisticalArbitrageEntry");
const { riskShareForType, applyLegRiskShare } = require("../../../core/risk-engine/typeRiskLadder");
const {
  buildAtrBaseline,
  checkNoTradeSessionGate,
  evaluateFeeEdgeGate,
} = require("../../../core/risk-engine/entryRiskGates");
const {
  computeDailyTrendStrength,
  getRegimeForDate,
  getDailyRegimeDetailsForDate,
  applyRegimeGate,
} = require("../../../core/signal-engine/dailyRegimeGate");
const {
  planSwingBtcProfile,
  checkWeeklyBtcData,
  classifyWeeklyBtcDirection,
  checkDailyBtcTransition,
  checkAtrVolatilityGate,
  managementModeFromTpMode,
} = require("../../../core/strategy-engine/ts/swingBtcPlanner");
const {
  computeWeeklyIndicators,
  weeklyValuesAtIndex,
  mapDailyDetailToProfileInput,
  resolveSwingBtcActivationForRun,
  createSwingBtcProfileContext,
  buildSwingBtcProfileMetadata,
} = require("../../../core/strategy-engine/ts/swingBtcProfileAdapter");
const {
  resolveScalpingGateFlags,
  resolveIntradayGateFlags,
  resolveSmcSessionGateFlags,
  resolveSwingGateFlags,
  buildSmcEntryFeatures,
  applySmcSideRegimeGate,
  applySmcFundingGuard,
  buildCostModelMeta,
  holdHoursBetween,
} = require("../../../core/strategy-engine/af/smcEntry");
const {
  initPositionExcursions,
  updatePositionExcursions,
  computeExcursionFields,
} = require("../../../shared/backtest/tradeExcursion");
const {
  resolveStrategyTimeframe,
  resolveRiskGeometry,
} = require("../../../config/strategyResearchConfig");
const {
  requiresHtfDirectionalBlock,
  requiresHtfFailClosed,
} = require("../../../config/htfMode");

/** Structured rejection error for explicit-but-ineligible profile requests. */
function profileRejectionError(reasonCode, detail = "") {
  const err = new Error(
    `Swing BTC profile rejected: ${reasonCode}${detail ? ` (${detail})` : ""}`
  );
  err.code = reasonCode;
  err.reasonCode = reasonCode;
  return err;
}

/** Infer single-TF profile leg when the caller did not pass tradeType. */
function resolveSingleProfileTradeType(opts = {}, cfg = {}) {
  const explicit = opts.tradeType ?? opts.config?.tradeType ?? cfg.tradeType;
  if (explicit) return explicit;
  const tf = String(
    opts.entryTfOverride ?? opts.entryTf ?? opts.config?.entryTf ?? cfg.entryTf ?? ""
  ).toLowerCase();
  if (tf === "4h") return "Swing";
  if (tf === "15m") return "Intraday";
  if (tf === "5m") return "Scalping";
  if (opts.config?.typeOverrides?.Swing?.profileId) return "Swing";
  // Infer from entry-candle spacing for direct runRealBacktest calls without
  // an explicit tradeType (the standard multi-type path passes Swing already).
  const arr = Array.isArray(opts.entryCandles) ? opts.entryCandles : null;
  if (arr && arr.length >= 2) {
    const tsLast = Number(arr[arr.length - 1]?.timestamp);
    const tsPrev = Number(arr[arr.length - 2]?.timestamp);
    const diff = tsLast - tsPrev;
    if (Math.abs(diff - 4 * 3600_000) < 60_000) return "Swing";
    if (Math.abs(diff - 15 * 60_000) < 5_000) return "Intraday";
    if (Math.abs(diff - 5 * 60_000) < 5_000) return "Scalping";
  }
  return null;
}

/** Resolve + validate an explicit profile request; throws only when flag is ON. */
function resolveRunProfileContext({ opts, cfg, strategyKey, tradeType, activeTypes = null, managementMode = null, contract = null, symbol = null }) {
  const activation = resolveSwingBtcActivationForRun({
    opts,
    config: opts.config || cfg,
    strategyKey,
    tradeType,
    activeTypes,
    symbol: symbol ?? opts.symbol ?? opts.config?.symbol ?? cfg.symbol ?? null,
    env: opts.profileEnv ?? process.env,
  });
  if (activation.requested && activation.featureEnabled && !activation.active) {
    throw profileRejectionError(activation.reasonCode, activation.profileId || strategyKey);
  }
  if (!activation.active) return null;
  return createSwingBtcProfileContext(activation, {
    config: cfg,
    legOverrides: cfg.typeOverrides?.Swing ?? {},
    managementMode: managementMode ?? managementModeFromTpMode(cfg.tpMode),
    contract,
  });
}

/**
 * Run a faithful server-side backtest.
 *
 * @param {Object}   opts
 * @param {Array}    opts.entryCandles  - entry-TF candles {timestamp,open,high,low,close,volume}
 * @param {Array}    opts.htfCandles    - HTF candles (null = no HTF filter)
 * @param {string}   opts.strategyKey   - e.g. "ADAPTIVE_FUSION"
 * @param {number}   opts.capital       - starting capital
 * @param {Object}   [opts.config]      - override of the canonical strategy config
 * @param {boolean}  [opts.enableFees=true]
 * @param {boolean}  [opts.enableSlippage=false]
 * @returns {{trades:Array, equity:Array, stats:Object, meta:Object}}
 */
// Multi-position backtest (v3.0): each AF component opens independent positions
// Pass opts.debug=true to get a per-bar rejection log (capped at 500 entries).

// AF-SCALP-02: rolling mean of ATR — per-leg baseline for the relative ATR gate.
// cfg.atrMinMult/atrMaxMult are ABSOLUTE price-% bounds calibrated for a ~1h
// chart (SMC: 0.8-5%). Applied TF-agnostically they starve low-TF legs: 5m BTC
// ATR is 0.05-0.15%, so the 0.8% floor only passes during flash crashes
// (Scalping = 3 trades / 12 months, all in extreme candles, worst-possible
// fee+slippage conditions). The relative gate compares each bar's ATR to the
// leg's OWN recent baseline instead — "market not dead / not panicking" means
// the same thing on every timeframe.
async function _runMultiPositionBacktest(opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles) {
  const strategyKey = opts.strategyKey || "ADAPTIVE_FUSION";
  const startCapital = opts.capital || 1000;
  const strategyDisplayName = resolveStrategyDisplayName(strategyKey, cfg);

  // AF umbrella is a process singleton — clear ablation counters between runs.
  if (typeof strategy.resetAblation === "function") strategy.resetAblation();

  const indicators = calcIndicators(entryCandles, {
    emaFast: cfg.emaFast ?? 9,
    emaSlow: cfg.emaSlow ?? 21,
    emaTrend: cfg.emaTrend ?? 50,
    rsiPeriod: cfg.rsiPeriod ?? 14,
    atrPeriod: cfg.atrPeriod ?? 14,
  });

  // Replay candles are immutable and this cache belongs to one job/leg only.
  // Reuse overlapping event calculations without changing the signal rules.
  indicators.wyckoffEventCache = { entries: new Map(), signature: null };

  // Session / hour filters (Wyckoff Scalping blockedUtcHours, AMT VWAP) need bar times.
  if (!indicators.timestamps) {
    indicators.timestamps = entryCandles.map((c) => c.timestamp ?? c.openTime ?? c.time ?? null);
  }

  // SMART_MONEY_CONCEPTS entry-TF ADX (chop gate) + MEAN_REVERSION ADX regime gate (MD-SUB-01):
  // calcIndicators does not populate adx — attach it for strategies that need it.
  if (isSmcKey(strategyKey) || isMRKey(strategyKey)) {
    indicators.adx = calcADX(indicators.highs, indicators.lows, indicators.closes, 14).adx;
  }

  const htfPtr = htfCandles?.length ? buildHtfIndexPointer(entryCandles, htfCandles) : null;
  const htfTrendCache = new Map();

  // Pre-compute HTF EMA fast/slow + ATR arrays for htfTrendStrength (mirrors BotEngine live calc)
  let htfEmaFastArr = null, htfEmaSlowArr = null, htfAtrArr = null;
  if (htfCandles?.length) {
    const htfCloses = htfCandles.map(c => c.close);
    const htfHighs  = htfCandles.map(c => c.high);
    const htfLows   = htfCandles.map(c => c.low);
    htfEmaFastArr = calcEMA(htfCloses, cfg.htfEmaFast ?? 9);
    htfEmaSlowArr = calcEMA(htfCloses, cfg.htfEmaSlow ?? 21);
    htfAtrArr     = calcATR(htfHighs, htfLows, htfCloses, cfg.atrPeriod ?? 14);
  }

  // Pre-compute daily trend strength for regime gate
  let dailyTrendCache = null;
  if (opts.dailyCandles?.length) {
    const dailyCloses = opts.dailyCandles.map(c => c.close);
    const dailyHighs = opts.dailyCandles.map(c => c.high);
    const dailyLows = opts.dailyCandles.map(c => c.low);
    const dailyTrend = computeDailyTrendStrength({
      close: dailyCloses,
      high: dailyHighs,
      low: dailyLows,
    });

    // Build a causal dateMap: an intraday bar on date D may only use the
    // previous fully closed daily candle (D-1). Mapping D to its own daily
    // index leaks that day's final close/high/low into an intraday decision.
    const dailyDateMap = new Map();
    for (let i = 1; i < opts.dailyCandles.length; i++) {
      const dateStr = new Date(opts.dailyCandles[i].timestamp).toISOString().split("T")[0];
      dailyDateMap.set(dateStr, i - 1);
    }
    // If the feed has not published the current day's candle yet, allow the
    // next calendar date to use the last fully closed candle as well.
    const dailyLast = new Date(opts.dailyCandles.at(-1).timestamp);
    dailyLast.setUTCDate(dailyLast.getUTCDate() + 1);
    dailyDateMap.set(dailyLast.toISOString().split("T")[0], opts.dailyCandles.length - 1);

    dailyTrendCache = { dailyTrend, dateMap: dailyDateMap };
  }

  function htfStrengthAt(i) {
    if (!htfPtr || !htfEmaFastArr) return null;
    return htfStrengthAtIndex(htfPtr[i], htfEmaFastArr, htfEmaSlowArr, htfAtrArr);
  }

  function htfTrendAt(i) {
    if (!htfPtr) return null;
    const j = htfPtr[i];
    if (htfTrendCache.has(j)) return htfTrendCache.get(j);
    const trend = htfEmaFastArr
      ? htfTrendAtIndex(j, htfCandles, htfEmaFastArr, htfEmaSlowArr, cfg)
      : detectHTFTrend(htfCandles.slice(0, j + 1), {
        htfEmaFast: cfg.htfEmaFast ?? 9,
        htfEmaSlow: cfg.htfEmaSlow ?? 21,
        sidewaysThresholdPct: cfg.sidewaysThresholdPct ?? 0.2,
      });
    htfTrendCache.set(j, trend);
    return trend;
  }

  const loopTiming = process.env.BACKTEST_TIMING === "1" ? Date.now() : 0;

  const trades = [];
  const equity = [{ date: isoOf(entryCandles[0]), value: startCapital }];
  const debugLog = opts.debug ? [] : null; // per-bar rejection log (debug mode only)

  // Multi-position state: Map<componentId, { side, entry, sl, tp, size, openIdx, ... }>
  const positions = new Map();
  const componentCooldown = new Map();
  const componentConsecLoss = new Map();

  // EXECUTION-STAGE ablation — instruments the gap between "signal fired inside
  // detectSignalMulti" and "position actually opened". The strategy-internal
  // funnel (SmartMoneyConceptsStrategy._ablation) stops at "passed"; these
  // counters make every `continue` in the execution loop below visible, so a
  // "N passed → 0 trades" run can be attributed to a specific execution gate.
  // Purely observational — does NOT change any gate logic or threshold.
  const execAbl = {
    signalBars: 0,     // bars where multiSignal[componentId] was non-null
    rejRegimeGate: 0,  // applyRegimeGate → allow:false (daily regime hard-block)
    rejSideRegime: 0,  // applySmcSideRegimeGate → allow:false (Side×Regime)
    rejFunding: 0,     // Swing funding guard → allow:false
    rejPositionOpen: 0,// component already has an open position
    rejCooldown: 0,    // post-loss cooldown still active
    rejConsecLoss: 0,  // max consecutive losses reached
    rejDailyTrades: 0, // maxTradesPerDay reached
    rejDailyLoss: 0,   // maxDailyLossPct (incl floating) reached
    rejAtrGate: 0,     // ATR relative/absolute range gate
    rejSlTp: 0,        // sl/tp not finite
    rejFeeEdge: 0,     // planned reward too small versus fee + slippage
    rejSize: 0,        // computed position size <= 0
    opened: 0,         // positions.set(...) actually executed
  };

  let capital = startCapital;
  let dayKey = null;
  let dailyTradeCount = 0;
  let dailyLoss = 0;
  let dailyStartCapital = startCapital;

  const maxConsecLoss = cfg.maxConsecLoss ?? 3;
  const maxTradesPerDay = cfg.maxTradesPerDay ?? 6;
  const maxDailyLossPct = cfg.maxDailyLossPct ?? 0.03;
  const atrMinPct = cfg.atrMinMult ?? 0;
  const atrMaxPct = cfg.atrMaxMult ?? Infinity;

  // atrGateRelative is a PER-LEG flag (typeOverrides[componentId].atrGateRelative),
  // not a top-level one — this engine races multiple components (Scalping/Intraday/
  // Swing) in the SAME loop, so the relative-vs-absolute decision must be resolved
  // per componentId below, not once here off cfg.atrGateRelative (which is never
  // set at top level and previously made the relative gate permanently dead code).
  // Precompute unconditionally — building the array is cheap (single pass over ATR).
  const atrBaselineArr = buildAtrBaseline(indicators.atr);
  const cooldownMs = (cfg.cooldownAfterLoss ?? 0) * 60000;
  const riskPerTrade = cfg.riskPerTrade ?? 0.01;

  const warmup = Math.max(cfg.emaSlow ?? 21, cfg.atrPeriod ?? 14, 30) + 2;


  // (see checkPartialMilestones in runRealBacktest). Previously this multi-position
  // engine — the one SMART_MONEY_CONCEPTS/triple-type backtests actually use — had NO partial-TP
  // path at all: "Is Partial" was always false regardless of the FE tpMode toggle.
  // Per-leg tpMode is resolved onto cfg in runTripleTypeBacktest; an explicit
  // run-level selection (Fixed/Partial) overrides the leg's strategy default.
  const tpModeCfg = cfg.tpMode ?? "full";
  const slPlusEnabled = tpModeCfg === "partial" && (cfg.slPlusEnabled ?? true);
  const slPlusPartial1Pct = cfg.slPlusPartial1Pct ?? 0.40;
  const slPlusPartial2Pct = cfg.slPlusPartial2Pct ?? 0.275;
  // Ladder trigger points in R-multiples. Per-leg via typeOverrides[type] (cfg
  // here is already the per-type merged config in runTripleTypeBacktest) — the
  // milestone 1/2 R-thresholds were hardcoded 1.0/2.0 regardless of tradeType,
  // so a leg-specific ladder (e.g. Swing 1.5R/2.67R) could never be tested.
  const slPlusM1R = cfg.slPlusM1R ?? 1.0;
  const slPlusM2R = cfg.slPlusM2R ?? 2.0;
  // 0 = true breakeven; default 0.3 locks a small buffer (VAULT lesson).
  const slPlusBeOffsetR = Number.isFinite(cfg.slPlusBeOffsetR) ? cfg.slPlusBeOffsetR : 0.3;

  function checkPartialMilestones(componentId, position, c, exitIdx) {
    if (!slPlusEnabled || !position || position.remainingSize <= 0) return;
    const R = position.R;
    if (!Number.isFinite(R) || R <= 0) return;

    const favorableExtreme = position.side === "LONG" ? c.high : c.low;
    const gain = position.side === "LONG" ? favorableExtreme - position.entry : position.entry - favorableExtreme;
    const rMult = gain / R;
    const m1R = position.slPlusM1R ?? slPlusM1R;
    const m2R = position.slPlusM2R ?? slPlusM2R;
    const p1 = position.slPlusPartial1Pct ?? slPlusPartial1Pct;
    const p2 = position.slPlusPartial2Pct ?? slPlusPartial2Pct;
    const beOff = Number.isFinite(position.slPlusBeOffsetR) ? position.slPlusBeOffsetR : slPlusBeOffsetR;

    const partialAt = (price, size, reason, newSL) => {
      let px = price;
      // Partial takes are limit exits at the R-level (same as TP), not market stops.
      const compOv = cfg.typeOverrides?.[componentId] || {};
      const useMaker = compOv.makerEntry === true || cfg.makerEntry === true || position.makerEntry === true;
      const makerRate = cfg.makerFeeRate ?? 0.0002;
      if (slip && !useMaker) px = position.side === "LONG" ? px * (1 - slip) : px * (1 + slip);
      const grossPnl = position.side === "LONG" ? (px - position.entry) * size : (position.entry - px) * size;
      const entryFeeRate = useMaker ? makerRate : feeRate;
      const exitFeeRate = useMaker ? makerRate : feeRate;
      const fee = entryFeeRate * position.entry * size + exitFeeRate * px * size;
      const pnl = grossPnl - fee;
      capital += pnl;
      position.remainingSize -= size;
      position.slCurrent = newSL;
      const tradeTypeLabel = typeof strategy.getTradeTypeLabel === "function"
        ? strategy.getTradeTypeLabel(componentId)
        : componentId;
      trades.push(withBacktestEntryContext({
        date: isoOf(c),
        openTime: isoOf(entryCandles[position.openIdx]),
        closeTime: isoOf(c),
        side: position.side,
        strategy: strategyKey,
        component: tradeTypeLabel,
        tradeType: tradeTypeLabel,
        marketCond: position.marketCond,
        entry: position.entry,
        exit: px,
        sl: position.sl,
        tp: position.tp,
        size,
        grossPnl,
        fee,
        pnl,
        pnlPct: (pnl / (position.entry * size)) * 100,
        plannedRR: position.plannedRR,
        confidence: position.confidence ?? null,
        atr: position.atr ?? null,
        entryRsi: position.entryRsi ?? null,
        htfTrend: position.htfTrend ?? null,
        dailyRegime: position.dailyRegime ?? null,
        entryMeta: position.entryMeta ?? null,
        reason,
        result: pnl > 0 ? "win" : "loss",
        isPartial: true,
      }, position, position.winningComponent || strategyKey, position.strategyLabel || strategyDisplayName));
    };

    // Milestone 1: +slPlusM1R → partial (or 0% = BE-trail only), SL → entry±beOff*R.
    // p1≥1 (or size≈remaining) = full bank at m1R — no runner left for taker SL_TRAIL drag.
    if (!position.m1 && rMult >= m1R) {
      position.m1 = true;
      const partial = Math.min(position.originalSize * p1, position.remainingSize);
      const newSL = position.side === "LONG" ? position.entry + beOff * R : position.entry - beOff * R;
      const px = position.entry + (position.side === "LONG" ? m1R * R : -m1R * R);
      if (partial > 0 && partial >= position.remainingSize * 0.999) {
        closePosition(componentId, position, px, "TP", exitIdx);
        position.remainingSize = 0;
        return;
      } else if (partial > 0 && partial < position.remainingSize) {
        partialAt(px, partial, "Partial_1R", newSL);
      } else {
        position.slCurrent = newSL;
      }
    }

    // Milestone 2: +slPlusM2R → partial 27.5% of ORIGINAL (capped to 90% of remaining), SL → +1R
    if (position.m1 && !position.m2 && rMult >= m2R && position.remainingSize > 0) {
      position.m2 = true;
      const fromOriginal = position.originalSize * p2;
      const partial = Math.min(fromOriginal, position.remainingSize * 0.90);
      const newSL = position.side === "LONG" ? position.entry + R : position.entry - R;
      if (partial > 0 && partial < position.remainingSize) {
        partialAt(position.entry + (position.side === "LONG" ? m2R * R : -m2R * R), partial, "Partial_2R", newSL);
      } else {
        position.slCurrent = newSL;
      }
    }

    // Milestone 3: +3R → log-only marker, no partial (mirrors live)
    if (position.m1 && position.m2 && !position.m3 && rMult >= 3.0) {
      position.m3 = true;
    }
  }

  function closePosition(componentId, position, exitPrice, reason, exitIdx) {

    //   entry (limit-at-level)  → maker, no slippage
    //   TP exit (limit order)   → maker, no slippage
    //   SL / TIME_STOP (market) → taker, slippage applies
    // CSV3 forensics: gross PF 1.23 but net 0.95 — the whole gap is execution
    // cost. 26 wins were paying taker on a TP that fills as a maker limit.
    const compOv = cfg.typeOverrides?.[componentId] || {};
    const useMaker = compOv.makerEntry === true || cfg.makerEntry === true;
    const makerRate = cfg.makerFeeRate ?? 0.0002;
    const isLimitExit = reason === "TP"; // TP = resting limit (maker); SL/time = market (taker)


    const closeSize = position.remainingSize ?? position.size;

    let px = exitPrice;
    // Slippage only on MARKET exits (stop/time). Limit fills execute at the level.
    if (slip && !(useMaker && isLimitExit)) {
      px = position.side === "LONG" ? px * (1 - slip) : px * (1 + slip);
    }
    const grossPnl = position.side === "LONG"
      ? (px - position.entry) * closeSize
      : (position.entry - px) * closeSize;
    const entryFeeRate = useMaker ? makerRate : feeRate;
    const exitFeeRate  = (useMaker && isLimitExit) ? makerRate : feeRate;
    const fee = entryFeeRate * position.entry * closeSize + exitFeeRate * px * closeSize;
    const openTs = entryCandles[position.openIdx]?.timestamp ?? 0;
    const closeTs = entryCandles[exitIdx]?.timestamp ?? 0;
    const funding = estimateFundingCost(
      position.entry, closeSize, openTs, closeTs,
      cfg.simulateFunding !== false && feeRate > 0,
      cfg.fundingRate8h ?? FUNDING_RATE_8H
    );
    const pnl = grossPnl - fee - funding;
    capital += pnl;

    // Sprint 13 Fee=0 audit: if cost model is ON, never emit silent zero fees
    // on a real-sized close (guards against makerRate/feeRate misconfig).
    let feeOut = fee;
    if (feeRate > 0 && closeSize > 0 && feeOut === 0) {
      feeOut = feeRate * (position.entry + px) * closeSize;
    }

    if (pnl < 0) {
      const compLoss = (componentConsecLoss.get(componentId) || 0) + 1;
      componentConsecLoss.set(componentId, compLoss);
      dailyLoss += Math.abs(pnl);
      componentCooldown.set(componentId, (entryCandles[exitIdx].timestamp ?? 0) + cooldownMs);
    } else {
      componentConsecLoss.set(componentId, 0);
    }

    const closeTime = isoOf(entryCandles[exitIdx]);
    // Use human-readable trade type label if strategy supports it
    const tradeTypeLabel = typeof strategy.getTradeTypeLabel === "function"
      ? strategy.getTradeTypeLabel(componentId)
      : componentId;

    const holdHours = holdHoursBetween(openTs, closeTs);
    const excursions = computeExcursionFields(position, px);

    trades.push(withBacktestEntryContext({
      date: closeTime,
      openTime: isoOf(entryCandles[position.openIdx]),
      closeTime,
      side: position.side,
      strategy: strategyKey,
      component: tradeTypeLabel,
      tradeType: tradeTypeLabel,
      marketCond: position.marketCond || "NORMAL",
      entry: position.entry,
      exit: px,
      sl: position.sl,
      tp: position.tp,
      size: closeSize,
      grossPnl,
      fee: feeOut,
      funding,
      pnl,
      pnlPct: closeSize > 0 ? (pnl / (position.entry * closeSize)) * 100 : 0,
      plannedRR: position.plannedRR,
      confidence: position.confidence ?? null,
      // GROK-FIX: entry-context snapshot forwarded for post-hoc Grok Confirm Gate.
      atr: position.atr ?? null,
      entryRsi: position.entryRsi ?? null,
      htfTrend: position.htfTrend ?? null,
      dailyRegime: position.dailyRegime ?? "UNKNOWN",
      entryMeta: position.entryMeta ?? null,
      // Sprint 13 ML / confidence component columns
      sweepStrength: position.sweepStrength ?? null,
      fvgSizeAtr: position.fvgSizeAtr ?? null,
      obDistanceAtr: position.obDistanceAtr ?? null,
      displacementPct: position.displacementPct ?? null,
      htfAdx: position.htfAdx ?? null,
      hourUtc: position.hourUtc ?? null,
      volumeRatio: position.volumeRatio ?? null,
      bbWidth: position.bbWidth ?? null,
      bbSqueezeWidthAtr: position.bbSqueezeWidthAtr ?? null,
      breakoutVolumeRatio: position.breakoutVolumeRatio ?? null,
      retestDepthAtr: position.retestDepthAtr ?? null,
      rejectionWickPct: position.rejectionWickPct ?? null,
      consolidationBars: position.consolidationBars ?? null,
      breakoutCandleAtr: position.breakoutCandleAtr ?? null,
      fundingRateAtEntry: position.fundingRateAtEntry ?? null,
      fundingForecast24h: position.fundingForecast24h ?? null,
      holdHours,
      confSweepStrength: position.confSweepStrength ?? null,
      confFvgSize: position.confFvgSize ?? null,
      confDisplacementPct: position.confDisplacementPct ?? null,
      confHtfAlignment: position.confHtfAlignment ?? null,
      confMitigationDepth: position.confMitigationDepth ?? null,
      confObConfluence: position.confObConfluence ?? null,
      sweepAgeBars: position.sweepAgeBars ?? null,
      sweepToChochBars: position.sweepToChochBars ?? null,
      chochToEntryBars: position.chochToEntryBars ?? null,
      mfe: excursions.mfe,
      mae: excursions.mae,
      mfePercent: excursions.mfePercent,
      maePercent: excursions.maePercent,
      exitEfficiency: excursions.exitEfficiency,
      vpVwapLevel: position.vpVwapLevel ?? null,
      vpVahLevel: position.vpVahLevel ?? null,
      vpValLevel: position.vpValLevel ?? null,
      vpPocLevel: position.vpPocLevel ?? null,
      vpTriggerType: position.vpTriggerType ?? null,
      // Sprint 15 ML enrichments — only defined position keys (null must not
      // overwrite explicit mfe/mae/sweepAgeBars set above).
      ...Object.fromEntries(
        ALL_ML_ENRICH_KEYS
          .filter((k) => !k.startsWith("vp"))
          .filter((k) => position[k] != null)
          .map((k) => [k, position[k]])
      ),
      reason,
      result: pnl > 0 ? "win" : "loss",
      isPartial: false,
    }, position, position.winningComponent || strategyKey, position.strategyLabel || strategyDisplayName));
    positions.delete(componentId);
  }

  const totalBars = entryCandles.length;
  const progressEvery = Math.max(500, Math.floor(totalBars / 100));

  // Main loop
  for (let i = warmup; i < entryCandles.length; i++) {
    // Abort check + progress emit
    if (opts.abortSignal?.aborted) break;
    if (i % progressEvery === 0 && opts.onProgress) {
      opts.onProgress(Math.round(i / totalBars * 100), i, totalBars);
    }
    // BT-FIX: yield every 250 bars on large runs (was 500). AF Wyckoff+VSA is ~3×
    // heavier per bar; keep the main/worker event loop free for health + job polls.
    // Child-process isolation (BacktestJobService) is the primary 502 guard; this
    // yield still matters for BACKTEST_ISOLATE=0 and for IPC progress flush.
    const yieldEvery = totalBars > 20_000 ? 250 : 500;
    if (i % yieldEvery === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const c = entryCandles[i];
    const price = c.close;
    const atr = scalarIndicator(indicators.atr[i], { min: 0, max: 1e9 });
    if (atr == null || price == null) {
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }

    const dk = (isoOf(c) || "").slice(0, 10);
    if (dk !== dayKey) {
      dayKey = dk;
      dailyTradeCount = 0;
      dailyLoss = 0;
      dailyStartCapital = capital;
      // Daily reset: consecutive loss counters reset each day (mirrors live bot daily restart).
      // Prevents one bad day from permanently blocking a component across months of backtest.
      componentConsecLoss.clear();
    }

    // Monitor all open positions for SL/TP / TIME_STOP (maxHoldHours)
    for (const [componentId, pos] of positions.entries()) {

      // the SL/TP check below (mirrors runRealBacktest's single-position order).
      updatePositionExcursions(pos, c);
      checkPartialMilestones(componentId, pos, c, i);
      if (!positions.has(componentId)) continue; // safety: milestone logic never fully closes, but guard anyway

      // TIME_STOP: typeOverrides[leg].maxHoldHours (Scalping 2h / Intraday 6h / Swing 120h).
      const holdOv = cfg.typeOverrides?.[pos.component || componentId] || {};
      const maxHoldHours = holdOv.maxHoldHours
        ?? holdOv.scalpingMaxHoldHours
        ?? holdOv.swingMaxHoldHours
        ?? (componentId === "Scalping" ? cfg.maxHoldHours : undefined);
      if (maxHoldHours) {
        const openTs = entryCandles[pos.openIdx]?.timestamp ?? 0;
        const holdMs = (c.timestamp ?? 0) - openTs;
        if (holdMs > maxHoldHours * 3600 * 1000) {
          closePosition(componentId, pos, price, "TIME_STOP", i);
          continue;
        }
      }

      const stopLevel = pos.slCurrent;
      const hitSL = pos.side === "LONG" ? c.low <= stopLevel : c.high >= stopLevel;
      const hitTP = pos.side === "LONG" ? c.high >= pos.tp : c.low <= pos.tp;
      if (hitSL) {
        closePosition(componentId, pos, stopLevel, pos.m1 ? "SL_TRAIL" : "SL", i);
      } else if (hitTP) {
        closePosition(componentId, pos, pos.tp, "TP", i);
      }
    }

    // Check market conditions
    const emaF = indicators.emaFast?.[i];
    const emaS = indicators.emaSlow?.[i];
    const volatility = atr && price ? (atr / price) * 100 : 1.0;
    const emaDelta = emaS > 0 ? Math.abs(emaF - emaS) / emaS : 0;
    const trendStrength = Math.min(emaDelta * 50, 1.0);

    const htfTrend = htfTrendAt(i);
    if (htfTrend === "UNKNOWN") continue; // fail-closed

    const entryDate = new Date(c.timestamp).toISOString().split("T")[0];
    const dailyRegime = dailyTrendCache ? getRegimeForDate(entryDate, dailyTrendCache) : "UNKNOWN";

    // Detect multi-component signals (AF v3.0 / SMC v3.1)
    const multiSignal = strategy.detectSignalMulti(indicators, i, {
      // BT-FIX: spread full strategy config so SMC knobs (smcMinConfidenceA/B/C,
      // smcEnabledComponents, smcSweepVolMult, smcOBDispMult, …) actually reach
      // the detector. Previously only af* keys were forwarded, so detectSignalMulti
      // used its internal `?? 60` defaults and ignored our tuned gates → Scalping 0.
      ...cfg,
      balance: capital,
      volatility,
      trend_strength: trendStrength,
      htfTrend,
      htfTrendStrength: htfStrengthAt(i), // v3.3 fix: was missing → htfTrendStrengthMin gate blocked all
      maxEntryExtensionATR: cfg.maxEntryExtensionATR,
      afRejectOnDissent: cfg.afRejectOnDissent,
      pairTier: cfg.pairTier,
      tierOverrides: cfg.tierOverrides,
      volSmaMultiplier: cfg.volSmaMultiplier,
      marketThresholds: cfg.marketThresholds,
      afEnabledComponents: cfg.afEnabledComponents,
      afMinComponentConfidence: cfg.afMinComponentConfidence,
      afMinAggregateConfidence: cfg.afMinAggregateConfidence,

      regimeDetection: cfg.regimeDetection, // EMA gap thresholds, ADX strength
      typeOverrides: cfg.typeOverrides, // per-leg overrides (Scalping/Intraday/Swing)
      candleTimestamp: c.timestamp, // Sprint 13 session filter
      dailyRegime,
    });


    const nowMs = c.timestamp ?? 0; // backtest "now" = current candle time (NOT wall-clock)

    // Debug: log rejection reason for each bar (capped at 500 to avoid huge responses)
    if (debugLog != null && debugLog.length < 500) {
      const anyFired = ["Scalping", "Intraday", "Swing"].some(k => multiSignal[k]);
      if (!anyFired) {
        const blockReasons = [];
        const mc = multiSignal.meta?.marketCond;
        if (mc === "DEAD_MARKET")     blockReasons.push("DEAD_MARKET");
        if (mc === "CHOPPY_VOLATILE") blockReasons.push("CHOPPY_VOLATILE");
        if (htfTrend === "UNKNOWN")   blockReasons.push("htfTrend=UNKNOWN");
        const conf = multiSignal.meta?.confidence || {};
        const compSigs = {};
        // Re-run with gate off to see what the raw signal would have been
        const rawMulti = strategy.detectSignalMulti(indicators, i, {
          ...cfg,
          balance: capital, volatility, trend_strength: trendStrength,
          htfTrend, htfTrendStrength: htfStrengthAt(i),
          maxEntryExtensionATR: cfg.maxEntryExtensionATR,
          afEnabledComponents: cfg.afEnabledComponents,
          regimeDetection: cfg.regimeDetection,
          typeOverrides: cfg.typeOverrides,
          // gates OFF for diagnosis:
          smcMinConfidenceA: 0, smcMinConfidenceB: 0, smcMinConfidenceC: 0,
          afMinComponentConfidence: 0, afMinAggregateConfidence: 0,
        });
        for (const k of ["Scalping", "Intraday", "Swing"]) {
          compSigs[k] = rawMulti[k] ?? "null";
          if (rawMulti[k] && !multiSignal[k]) {
            const c_ = conf[k];
            if (c_ != null && c_ < (cfg.afMinComponentConfidence ?? 60)) {
              blockReasons.push(`${k}: conf=${c_}<${cfg.afMinComponentConfidence ?? 60}`);
            } else {
              blockReasons.push(`${k}: htf/chase/netEdge block`);
            }
          }
        }
        debugLog.push({
          date: isoOf(c), bar: i, marketCond: mc, htfTrend,
          volatility: +volatility.toFixed(3), trendStrength: +trendStrength.toFixed(3),
          rawSignals: compSigs, confidence: conf, blockReasons,
        });
      }
    }

    // Check each trade type for independent entry (type names + legacy letters deduped by position Map).
    // opts.activeComponents restricts which components can open (used by triple-TF backtest so each
    // trade-type run only opens its own component on the correct TF data).
    const tradeTypeKeys = opts.activeComponents ?? ["Scalping", "Intraday", "Swing"];
    for (const componentId of tradeTypeKeys) {
      const signal = multiSignal[componentId];
      if (!signal) continue;
      execAbl.signalBars += 1;

      // Apply daily regime gate — block momentum strategies during chop, reduce size for structure
      const entryDate = new Date(c.timestamp).toISOString().split("T")[0];
      const dailyRegime = dailyTrendCache ? getRegimeForDate(entryDate, dailyTrendCache) : "UNKNOWN";
      const scalpFlags = componentId === "Scalping"
        ? resolveScalpingGateFlags({ ...cfg, ...(cfg.typeOverrides?.Scalping || {}) })
        : {};
      const intradayFlags = componentId === "Intraday"
        ? resolveIntradayGateFlags({ ...cfg, ...(cfg.typeOverrides?.Intraday || {}) })
        : {};
      const swingFlags = componentId === "Swing"
        ? resolveSwingGateFlags({ ...cfg, ...(cfg.typeOverrides?.Swing || {}) })
        : {};
      const regimeResult = applyRegimeGate({
        signal,
        strategyKey,
        regime: dailyRegime,
        riskPerTrade,
        // Sprint 13: Side×Regime — block LONG in CHOP for Scalping (config flag)
        blockLongInChop: componentId === "Scalping" && scalpFlags.smcBlockLongInChop === true,
        // Sprint 22: Intraday — block ALL sides in CHOP (both sides lose on BNB data)
        blockAllInChop: componentId === "Intraday" && intradayFlags.smcBlockAllInChop === true,
      });
      if (!regimeResult.allow) { execAbl.rejRegimeGate += 1; continue; }

      // Redundant explicit check (same gate) so unit tests / future callers that
      // bypass applyRegimeGate still see the Side×Regime contract.
      if (componentId === "Scalping") {
        const sideGate = applySmcSideRegimeGate({
          signal,
          dailyRegime,
          enabled: scalpFlags.smcBlockLongInChop === true,
        });
        if (!sideGate.allow) { execAbl.rejSideRegime += 1; continue; }
      }
      if (componentId === "Intraday") {
        const sideGate = applySmcSideRegimeGate({
          signal,
          dailyRegime,
          enabled: intradayFlags.smcBlockAllInChop === true,
          blockAllInChop: true,
        });
        if (!sideGate.allow) { execAbl.rejSideRegime += 1; continue; }
      }

      // Sprint 13 Swing: skip entry on extreme perp funding premium
      const fundingRateNow = cfg.fundingRate ?? indicators.fundingRate?.[i] ?? null;
      if (componentId === "Swing" && swingFlags.smcFundingGuard) {
        const fundGate = applySmcFundingGuard({
          signal,
          fundingRate: fundingRateNow,
          enabled: true,
          maxAbsRate: swingFlags.smcMaxFundingRate,
        });
        if (!fundGate.allow) { execAbl.rejFunding += 1; continue; }
      }

      // AF-SWING-V3: confidence/RVOL/ATR-tiered position size (SWING_ENGINE_V3.md
      // improvement 9). No-op (multiplier 1) unless typeOverrides.Swing.smcSwingV3Gate
      // is enabled — see SmartMoneyConceptsStrategy._evaluateSwingV3Gate.
      const swingV3Mult = componentId === "Swing" ? (multiSignal.meta?.swingV3?.sizeMultiplier ?? 1) : 1;
      const adjustedRiskPerTrade = regimeResult.riskPerTrade * swingV3Mult;

      // Skip if component already has open position
      if (positions.has(componentId)) { execAbl.rejPositionOpen += 1; continue; }

      // Skip if component in cooldown (use candle time, not Date.now())
      const cooldown = componentCooldown.get(componentId);
      if (cooldown && nowMs < cooldown) { execAbl.rejCooldown += 1; continue; }

      // Skip if component exceeded max consecutive loss
      const compLoss = componentConsecLoss.get(componentId) || 0;
      if (compLoss >= maxConsecLoss) { execAbl.rejConsecLoss += 1; continue; }

      // Check daily limits — include floating loss (live BotEngine._checkRiskGates parity)
      if (dailyTradeCount >= maxTradesPerDay) { execAbl.rejDailyTrades += 1; continue; }
      const floatingLoss = [...positions.values()].reduce((s, p) => {
        const sz = p.remainingSize ?? p.size ?? 0;
        const u = p.side === "LONG"
          ? (price - p.entry) * sz
          : (p.entry - price) * sz;
        return u < 0 ? s + Math.abs(u) : s;
      }, 0);
      const dailyBase = dailyStartCapital || capital;
      if (dailyBase > 0 && (dailyLoss + floatingLoss) / dailyBase >= maxDailyLossPct) { execAbl.rejDailyLoss += 1; continue; }

      // Check ATR gate — relative to the leg's own baseline when enabled.
      // Per-leg atrMinMult/atrMaxMult/atrGateRelative (typeOverrides[componentId])
      // let each TF use its own band (e.g. 5m Scalping adaptive baseline ratio,
      // 15m Intraday / 4h Swing absolute floor 0.4%/0.8%). Falls back to the
      // top-level atrMinPct/atrMaxPct/cfg.atrGateRelative when a leg has no
      // override, so non-SMC strategies and live gating are unaffected.
      const compAtr = cfg.typeOverrides?.[componentId] || {};
      const compAtrMin = compAtr.atrMinMult ?? atrMinPct;
      const compAtrMax = compAtr.atrMaxMult ?? atrMaxPct;
      const compAtrGateRelative = compAtr.atrGateRelative ?? cfg.atrGateRelative ?? false;
      const compAtrRelMin = compAtr.atrRelMin ?? cfg.atrRelMin ?? 0.4;
      const compAtrRelMax = compAtr.atrRelMax ?? cfg.atrRelMax ?? 4.0;
      const atrPct = (atr / price) * 100;
      if (compAtrGateRelative && atrBaselineArr) {
        const base = atrBaselineArr[i];
        const rel = base > 0 ? atr / base : 1;
        if (rel < compAtrRelMin || rel > compAtrRelMax) { execAbl.rejAtrGate += 1; continue; }
      } else if (atrPct < compAtrMin || atrPct > compAtrMax) { execAbl.rejAtrGate += 1; continue; }

      // Calculate risk config for this component. Pass the REAL regime so
      // strongTrendTPMult (let winners run in STRONG_TREND) can fire — it was
      // hardcoded "NORMAL", so the ×1.8 TP extension never applied and every
      // winner was capped at the base RR.
      // Sprint 13 field SSOT:
      //   marketCond  = entry-TF vol/trend bucket (SMC meta)
      //   dailyRegime = daily ADX-proxy (STRONG_TREND/CHOP/TRANSITION/UNKNOWN)
      const marketCond = multiSignal.meta?.marketCond || "NORMAL";


      // Backtest uses full type names (Scalping/Intraday/Swing), not legacy A/B/C
      const typeOverride = cfg.typeOverrides?.[componentId] || {};
      const slMult = typeOverride.slAtrMult ?? cfg.slAtrMult;
      const tpMult = typeOverride.tpAtrMult ?? cfg.tpAtrMult;

      const riskCfg = strategy.calculateRiskConfig(price, atr, signal, componentId, {
        marketCond,
        strongTrendTPMult: cfg.strongTrendTPMult ?? 1,
        // Keep the strategy risk metadata aligned with the execution mode
        // resolved on the per-leg config above (Fixed/Full must not fall back
        // to Wyckoff's partial leg default).
        tpMode: cfg.tpMode,

        // typeConfig → cfg). Merged from typeOverrides per componentId.
        // Undefined = strategy's SUB_STRATEGIES defaults, so live and non-overridden legs are unchanged.
        slMultiplier: slMult,
        tpMultiplier: tpMult,
      });

      // Wyckoff (and others) may reject fee-toxic micro-SL via calculateRiskConfig → null
      if (!riskCfg || !(riskCfg.slDistance > 0) || !(riskCfg.tpDistance > 0)) {
        execAbl.rejSlTp += 1;
        continue;
      }

      // Apply pair-tier SL/TP adjustments for STABLE/VOLATILE classification
      // (live parity: BotEngine.js:2601-2602). cfg.pairSlMultiplier set by
      // PairClassifier.classify(...).paramOverrides.slMultiplier — a CONTINUOUS
      // function of the hybrid volatility score (v2.4, 1.0×-1.5×), not a fixed
      // per-tier step. Backtest must match live so tier backtest results align
      // with live trade behavior.
      const pairSlMult = cfg.pairSlMultiplier || 1;
      const slDist = riskCfg.slDistance * pairSlMult;
      const tpDist = riskCfg.tpDistance * pairSlMult;
      const sl = signal === "LONG" ? price - slDist : price + slDist;
      const tp = signal === "LONG" ? price + tpDist : price - tpDist;

      if (!Number.isFinite(sl) || !Number.isFinite(tp)) { execAbl.rejSlTp += 1; continue; }

      const makerEntry = typeOverride.makerEntry === true
        || cfg.makerEntry === true
        || cfg.entryMode === "maker";
      const feeEdge = evaluateFeeEdgeGate({
        price,
        tpDistance: tpDist,
        minEdgeFeeMultiple: cfg.minEdgeFeeMultiple,
        perSideFee: makerEntry ? (cfg.makerFeeRate ?? 0.0002) : feeRate,
        perSideSlippage: slip,
      });
      if (!feeEdge.ok) { execAbl.rejFeeEdge += 1; continue; }

      // Calculate position size — risk-based: the loss when SL is hit must equal
      // riskAmt. size = riskAmt / slDist. Dividing by the FULL SL→TP span (as
      // before) shrank every position ~2.8× → effective risk ~0.18% instead of
      // the configured 0.5%, which is why return + drawdown were both tiny.
      // riskSizingBasis:"initial" → size from startCapital (live parity via
      // BotEngine startCapital) so equity run-ups cannot inflate $ risk / MDD.
      const riskBase = cfg.riskSizingBasis === "initial" ? startCapital : capital;
      const riskAmt = riskBase * adjustedRiskPerTrade;
      const size = slDist > 0 ? riskAmt / slDist : 0;

      if (size <= 0) { execAbl.rejSize += 1; continue; }

      const lastMeta = resolveEnrichedSignalMeta(strategy, strategyKey, null, componentId);
      const meta = multiSignal.meta
        ? resolveEnrichedSignalMeta(strategy, strategyKey, multiSignal.meta, componentId)
        : lastMeta;
      const tradeLabel = resolveTradeDisplayName(strategyKey, cfg, meta, strategyDisplayName);
      const winningComponent = resolveWinningComponentKey(meta, strategy, strategyKey);

      // Sprint 13: granular ML features + confidence components for CSV
      const seqMeta = meta?.sequenceMeta ? { ...meta.sequenceMeta } : null;
      if (seqMeta && meta?.confidenceComponents && !seqMeta.confidenceComponents) {
        seqMeta.confidenceComponents = meta.confidenceComponents;
      }
      if (seqMeta && atr > 0 && seqMeta.obDistanceAbs != null) {
        seqMeta.obDistanceAtr = seqMeta.obDistanceAbs / atr;
      }
      const mlFeatures = buildSmcEntryFeatures(indicators, i, seqMeta, {
        atr,
        price,
        timestamp: c.timestamp,
        htfAdx: indicators.adx?.[i] ?? null,
        fundingRate: fundingRateNow,
        confidenceComponents: meta?.confidenceComponents ?? seqMeta?.confidenceComponents ?? null,
      });
      const brEnrich = extractBsBrEnrichment(meta || lastMeta);
      const mlEnrich = extractStrategyMlEnrichment(meta || lastMeta);

      // Open position
      positions.set(componentId, {
        side: signal,
        entry: price,
        sl,
        tp,
        size,
        riskAmt,
        openIdx: i,
        component: componentId,
        marketCond,
        plannedRR: riskCfg.riskReward,

        confidence: multiSignal.meta?.confidence?.[componentId]
          ?? meta?.gradedScore
          ?? meta?.componentConfidence
          ?? lastMeta?.gradedScore
          ?? lastMeta?.componentConfidence
          ?? null,
        // GROK-FIX: entry-context snapshot so the trade can be Grok-confirmed post-hoc.
        atr,
        entryRsi: indicators.rsi?.[i] ?? null,
        htfTrend,
        dailyRegime: dailyRegime || "UNKNOWN",
        entryMeta: lastMeta || multiSignal.meta || null,
        strategyLabel: tradeLabel,
        winningComponent,
        ...mlFeatures,
        ...brEnrich,
        ...definedEnrichmentOnly(mlEnrich),

        // is the live stop (moves to +0.3R/+1R as milestones fire), remainingSize
        // shrinks as partials execute; originalSize stays fixed for milestone %.
        R: slDist,
        slCurrent: sl,
        originalSize: size,
        remainingSize: size,
        m1: false,
        m2: false,
        m3: false,
        ...initPositionExcursions(),
      });
      execAbl.opened += 1;

      dailyTradeCount += 1;
    }

    equity.push({ date: isoOf(c), value: round2(capital) });
  }

  if (loopTiming) {
    const bars = Math.max(0, entryCandles.length - warmup);
    const ms = Date.now() - loopTiming;
    console.log(
      `[BACKTEST_TIMING] ${strategyKey}/${cfg.tradeType || "multi"} ${bars} bars ${ms}ms`
      + ` (${bars > 0 ? (ms / bars).toFixed(2) : "?"}ms/bar)`,
    );
  }

  // Compile stats
  const wins = trades.filter(t => t.result === "win");
  const losses = trades.filter(t => t.result === "loss");
  const totalReturn = ((capital - startCapital) / startCapital) * 100;

  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? "Inf" : "0.00");

  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  const riskReward = avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : "0.00";

  // Max drawdown
  let peak = startCapital, bal = startCapital, mdd = 0;
  for (const t of trades) {
    bal += t.pnl;
    peak = Math.max(peak, bal);
    mdd = Math.max(mdd, peak > 0 ? (peak - bal) / peak : 0);
  }

  // Sharpe
  const rets = trades.map(t => t.pnl);
  const avg = rets.length ? rets.reduce((s, r) => s + r, 0) / rets.length : 0;
  const std = rets.length > 1
    ? Math.sqrt(rets.reduce((s, r) => s + (r - avg) ** 2, 0) / (rets.length - 1))
    : 0;
  const sharpe = std > 0 ? ((avg / std) * Math.sqrt(252)).toFixed(2) : "0.00";

  return {
    ok: true,
    trades,
    equity,
    debugLog: debugLog ?? undefined, // only present when opts.debug=true
    execAblation: execAbl, // execution-stage funnel (signal → opened position)
    stats: {
      totalTrades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length > 0 ? (wins.length / trades.length * 100).toFixed(1) : "0.0",
      totalReturn: totalReturn.toFixed(2),
      finalCapital: capital.toFixed(2),
      profitFactor,
      avgWin: avgWin.toFixed(2),
      avgLoss: avgLoss.toFixed(2),
      riskReward,
      maxDrawdown: (mdd * 100).toFixed(2),
      sharpe,
      totalFees: trades.reduce((s, t) => s + (t.fee || 0), 0).toFixed(2),
    },
    meta: {
      strategyKey,
      entryBars: entryCandles.length,
      htfBars: htfCandles?.length ?? 0,
      higherTf: cfg.higherTf || null,
      feeRate: cfg._feeModel?.takerFeeRate ?? FEE_RATE_PER_SIDE,
      slippage: slip,
      // Sprint 13 Fee=0 audit — every window documents cost-model assumptions
      costModel: buildCostModelMeta({
        enableFees: feeRate > 0,
        feeRate: feeRate || (cfg._feeModel?.takerFeeRate ?? FEE_RATE_PER_SIDE),
        simulateFunding: cfg.simulateFunding !== false,
        fundingRate8h: cfg.fundingRate8h ?? FUNDING_RATE_8H,
      }),
      exchange: cfg._feeModel?.exchange,
      exchangeLabel: cfg._feeModel?.exchangeLabel,
      feeSchedule: cfg._feeModel ? {
        takerFeeRate: cfg._feeModel.takerFeeRate,
        makerFeeRate: cfg._feeModel.makerFeeRate,
        fundingRate8h: cfg._feeModel.fundingRate8h,
      } : undefined,
    },
  };
}

async function runTripleTypeBacktest(opts = {}) {
  const { strategyKey = "SMART_MONEY_CONCEPTS", capital: startCapital = 1000, enableFees = true, enableSlippage = false } = opts;

  const validation = strategyRegistry.validate(strategyKey);
  if (!validation.valid) throw new Error(`Invalid strategy "${strategyKey}": ${validation.error}`);
  const strategy = validation.strategy;

  const feeModel = resolveFeeModel({ ...opts, enableFees });
  const base = resolveBacktestStrategyDefaults(strategyKey, opts.config);
  const cfg = mergeBacktestCfg(base, opts.config, feeModel);
  const requestedTpMode = getExplicitTpMode(opts.config);
  const feeRate = feeModel.feeRate;

  // opts.typeOrder: Advance-config subset (e.g. ["Swing"]); risk weights normalize
  // over the ACTIVE types only, so a single active type gets the full combined cap.
  const typeOrder = Array.isArray(opts.typeOrder) && opts.typeOrder.length
    ? opts.typeOrder
    : ["Scalping", "Intraday", "Swing"];
  // The Swing BTC profile adapter is wired into the single-position engine
  // (runMultiTypeBacktest / runRealBacktest), not the AF triple-type engine.
  const tripleProfileActivation = resolveSwingBtcActivationForRun({
    opts,
    config: cfg,
    strategyKey,
    tradeType: typeOrder.length === 1 ? typeOrder[0] : null,
    activeTypes: typeOrder,
    symbol: opts.symbol ?? opts.config?.symbol ?? cfg.symbol ?? null,
    env: opts.profileEnv ?? process.env,
  });
  if (tripleProfileActivation.requested && tripleProfileActivation.featureEnabled) {
    throw profileRejectionError(
      tripleProfileActivation.reasonCode || "PROFILE_TRADE_TYPE_CONFLICT",
      "triple-type engine does not run profiles",
    );
  }
  const allTrades = [];
  const perTypeStats = {};

  // Capital is shared across types (concurrent risk).
  // riskPerTrade = COMBINED cap across all concurrent components; v2.8 splits it
  // by TYPE_RISK_WEIGHTS (Scalping 0.5 : Intraday 1 : Swing 2) instead of equally,
  // so Swing runners get full size and Scalping chop gets the least. Live parity:
  // BotEngine._handleMultiPositionSignal uses the SAME riskShareForType helper.
  // FULL PARITY: keep cooldownAfterLoss / maxConsecLoss from strategy config
  // (previously forced cooldown=0 and maxConsecLoss≥5 — broke 1:1 with live).
  const baseTypeConfig = {
    ...cfg,
  };


  // combined cap), normalized over the strategy's natural type set — running a
  // SUBSET (Advance type filter) must not inflate the remaining legs' risk.
  const riskTypeOrder = Array.isArray(opts.naturalTypeOrder) && opts.naturalTypeOrder.length
    ? opts.naturalTypeOrder
    : ["Scalping", "Intraday", "Swing"];
  for (const tradeType of typeOrder) {
    const legOverrides = cfg.typeOverrides?.[tradeType];
    const timeframe = resolveStrategyTimeframe(strategyKey, tradeType);
    const riskGeometry = resolveRiskGeometry(strategyKey, tradeType, cfg);
    const effectiveTpMode = resolveEffectiveTpMode({
      requestedTpMode,
      legTpMode: legOverrides?.tpMode,
      strategyTpMode: cfg.tpMode,
    });
    const typeConfig = {
      ...baseTypeConfig,

      // Lets the FE A/B new entry-engine flags on Scalping/Intraday while the
      // proven Swing leg keeps EXACT baseline behaviour. Ladder risk stays
      // authoritative (applied after the spread).
      ...(legOverrides ?? {}),
      // Explicit FE/API selection wins over the leg's strategy default.
      tpMode: effectiveTpMode,
      // Scope typeOverrides to the active leg only — prevents Intraday-only flags
      // (e.g. smcPivotStructure) from leaking into Scalping-only runs.
      typeOverrides: legOverrides ? { [tradeType]: legOverrides } : {},
      enabledComponents: [tradeType],
      smcEnabledComponents: [tradeType],
      higherTf: legOverrides?.higherTf || timeframe?.trend || cfg.higherTf,
      slAtrMult: legOverrides?.slAtrMult ?? cfg.slAtrMult ?? riskGeometry.slAtrMult,
      tpAtrMult: legOverrides?.tpAtrMult ?? cfg.tpAtrMult ?? riskGeometry.tpAtrMult,
      researchRiskGeometry: riskGeometry,
      // Per-leg riskMult / riskPerTrade (typeOverrides) — scale one leg without
      // changing sibling shares from typeRiskWeights.
      riskPerTrade: applyLegRiskShare(
        riskShareForType(tradeType, riskTypeOrder, cfg.riskPerTrade ?? 0.01, cfg.typeRiskWeights),
        legOverrides,
      ),
      tradeType,
      activeComponents: [tradeType],
      entryTf: timeframe?.entry || cfg.entryTf,
    };
    const entryCandles = opts.entryCandles?.[tradeType];
    const htfCandles   = opts.htfCandles?.[tradeType];

    if (!entryCandles?.length || entryCandles.length < 60) {
      perTypeStats[tradeType] = { skipped: true, reason: "Insufficient candles" };
      continue;
    }


    // can report exactly which gate throttles trade frequency in this run.
    if (typeof strategy.resetAblation === "function") {
      strategy.resetAblation();
    }


    // the most liquid pair — 0.05% default overstates fills; Scalping can set 0.02%.
    const typeSlip = enableSlippage
      ? (typeConfig.slippagePct ?? cfg.slippagePct ?? DEFAULT_SLIPPAGE)
      : 0;

    const typeResult = await _runMultiPositionBacktest(
      {
        ...opts,
        strategyKey,
        config: typeConfig,
        debug: false,
        activeComponents: [tradeType],
        abortSignal: opts.abortSignal,
        onProgress: opts.onProgress
          ? (pct, bar, total) => opts.onProgress(pct, bar, total, tradeType)
          : undefined,
      },
      strategy,
      typeConfig,
      feeRate,
      typeSlip,
      entryCandles,
      htfCandles || null,
    );

    // Tag each trade with its type (overwrite component field)
    for (const t of typeResult.trades) {
      allTrades.push({ ...t, component: tradeType, tradeType });
    }
    perTypeStats[tradeType] = {
      trades: typeResult.trades.length,
      wins: typeResult.trades.filter(t => t.result === "win").length,
      entryBars: entryCandles.length,
      htfBars: htfCandles?.length ?? 0,
      // Keep the effective geometry beside the funnel so research output can
      // be audited without reverse-engineering class fallbacks.
      riskGeometry,
      // Execution-stage funnel — how PASSED (strategy-gate) signals turn into
      // opened positions. Surfaces the blind spot between detectSignalMulti and
      // positions.set (e.g. the ATR relative gate eating every signal on real data).
      execAblation: typeResult.execAblation ?? null,
    };


    // exactly how many raw setups each gate removed → identifies the throttle
    // without running an N-way ablation.
    // Each AF component owns its OWN funnel counters. Resolve the ACTIVE racer
    // (SMC / WYCKOFF / VSA) so WYCKOFF/VSA jobs now surface THEIR own funnel
    // instead of SMC's (SMC's sequence still runs every bar as a side-effect, but
    // we read+attribute the active racer's counters).
    const ablKey = resolveAblationStrategyKey(strategyKey, typeConfig);
    if (ablKey && typeof strategy.getAblation === "function") {
      const a = strategy.getAblation(ablKey);
      if (a || perTypeStats[tradeType].execAblation) {
        const funnelText = formatStrategyFunnel(
          ablKey,
          a,
          perTypeStats[tradeType].execAblation,
          `${ablKey} filter funnel (${tradeType}, ${entryCandles.length} bars, ${allTrades.length} trades so far):`,
        );
        console.log(funnelText);
        perTypeStats[tradeType].ablation = a;
        perTypeStats[tradeType].ablationKey = ablKey;


        // clean file instead of grepping the noisy shared PM2 log. Includes the
        // running commit hash so we can confirm WHICH backend produced it (the
        // prod-vs-staging confusion). Overwritten each run.
        try {
          const outPath = path.join(process.cwd(), "ablation.txt");
          let commit = "unknown";
          try {
            commit = require("child_process")
              .execSync("git rev-parse --short HEAD", { cwd: process.cwd() })
              .toString().trim();
          } catch { /* git not available — ignore */ }
          const meta = opts.ablationMeta || {};
          const header = [
            `commit: ${commit}`,
            `strategy: ${ablKey}`,
            `tradeType: ${tradeType}`,
            `symbol: ${opts.symbol ?? "?"}`,
            `dataSource: ${opts.dataSource ?? "ui-backtest"}`,
            meta.exchange ? `exchange: ${meta.exchange}` : (opts.exchangeType ? `exchange: ${opts.exchangeType}` : null),
            meta.entryTf && meta.htfTf ? `timeframes: ${meta.entryTf}/${meta.htfTf}` : null,
            meta.entryBars != null ? `entryBars: ${meta.entryBars}` : null,
            meta.htfBars != null ? `htfBars: ${meta.htfBars}` : null,
            meta.coverage != null ? `coverage: ${meta.coverage}%` : null,
          ].filter(Boolean).join("\n");
          fs.writeFileSync(
            outPath,
            `${header}\n\n${funnelText}\n`,
            "utf8",
          );
        } catch (e) {
          console.log("gagal tulis file ablation:", e.message);
        }
      }
    }
  }

  // Sort all trades by openTime
  allTrades.sort((a, b) => new Date(a.openTime || a.date) - new Date(b.openTime || b.date));

  // ── GROK CONFIRM GATE (post-hoc, AF real engine) ──────────────────────────
  // Send each produced entry to Grok; drop rejected trades, then recompute stats
  // over the survivors. This is what makes the "Grok Confirm Gate (AI)" toggle
  // actually affect Adaptive Fusion (previously bypassed).
  let grokResult = null;
  if (opts.grokGate) {
    grokResult = await _applyGrokGate(allTrades, {
      strategyKey,
      symbol: opts.symbol,
      userId: opts.userId,
      grokConfirmFn: opts.grokConfirmFn,
      onGrokProgress: opts.onGrokProgress,
    });
  }
  let workingTrades = grokResult ? grokResult.trades : allTrades;

  let ragResult = null;
  if (opts.ragGate) {
    ragResult = await _applyRagGate(workingTrades, {
      strategyKey,
      symbol: opts.symbol,
      onRagProgress: opts.onRagProgress,
    });
    workingTrades = ragResult.trades;
  }
  const finalTrades = workingTrades;
  const gateApplied = !!(opts.grokGate || opts.ragGate);
  const reconciledPerTypeStats = gateApplied
    ? _refreshPerTypeStatsFromTrades(perTypeStats, finalTrades, startCapital)
    : perTypeStats;

  const { equity, stats } = _computeTripleStats(finalTrades, startCapital);

  return {
    ok: true,
    trades: finalTrades,
    equity,
    perTypeStats: reconciledPerTypeStats,
    stats,
    grokGate: !!opts.grokGate,
    grokStats: grokResult?.stats ?? null,
    grokLogs: grokResult?.logs ?? null,
    ragGate: !!opts.ragGate,
    ragStats: ragResult?.stats ?? null,
    ragLogs: ragResult?.logs ?? null,
    meta: {
      strategyKey,
      mode: "triple-timeframe",
      perTypeStats: reconciledPerTypeStats,
      grokGate: !!opts.grokGate,
      grokStats: grokResult?.stats ?? null,
      ragGate: !!opts.ragGate,
      ragStats: ragResult?.stats ?? null,
      exchange: feeModel.exchange,
      exchangeLabel: feeModel.exchangeLabel,
      feeSchedule: {
        takerFeeRate: feeModel.takerFeeRate,
        makerFeeRate: feeModel.makerFeeRate,
        fundingRate8h: feeModel.fundingRate8h,
      },
    },
  };
}

async function runRealBacktest(opts = {}) {
  const {
    entryCandles = [],
    htfCandles = null,
    strategyKey = "ADAPTIVE_FUSION",
    capital: _startCapital = 1000,
    enableFees = true,
    enableSlippage = false,
  } = opts;

  const validation = strategyRegistry.validate(strategyKey);
  if (!validation.valid) {
    throw new Error(`Invalid strategy "${strategyKey}": ${validation.error}`);
  }
  const strategy = validation.strategy;

  // Canonical live config (legacyStrategies) merged with caller overrides.
  const feeModel = resolveFeeModel({ ...opts, enableFees });
  const base = resolveBacktestStrategyDefaults(strategyKey, opts.config);
  const cfg = mergeBacktestCfg(base, opts.config, feeModel);

  const feeRate = feeModel.feeRate;
  const slip = enableSlippage ? (cfg.slippagePct ?? DEFAULT_SLIPPAGE) : 0;

  // Multi-position mode (v3.0): ADAPTIVE_FUSION opens up to 3 concurrent positions
  const multiPosMode = opts.useMultiPosition || strategyKey === "ADAPTIVE_FUSION";

  // Opt-in Swing BTC profile: flag off / no profileId => legacy path untouched.
  const singleTradeType = resolveSingleProfileTradeType(opts, cfg);
  const profileContext = resolveRunProfileContext({
    opts,
    cfg,
    strategyKey,
    tradeType: singleTradeType,
    activeTypes: Array.isArray(opts.config?.activeTypes) ? opts.config.activeTypes : null,
    contract: opts.contract ?? cfg.contract ?? opts.config?.contract ?? null,
    symbol: opts.symbol ?? opts.config?.symbol ?? null,
  });
  if (profileContext && multiPosMode) {
    throw profileRejectionError("PROFILE_TRADE_TYPE_CONFLICT", "multi-position engine");
  }

  if (multiPosMode) {
    return await _runMultiPositionBacktest(opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles);
  }

  return await _runSinglePositionBacktest(
    opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles, profileContext
  );
}

/**
 * Single-position engine (strategy.detectSignal contract — SL/TP only, no fusion
 * voting). Used by runRealBacktest's non-AF single-TF path, and by
 * runMultiTypeBacktest below (TREND_FOLLOWING/MEAN_REVERSION running as a subset of AF's own
 * Scalping/Intraday/Swing "types" — one call per type — so a failing type
 * degrades to 0 trades instead of killing the whole backtest, mirroring AF's
 * triple-TF resilience without AF's detectSignalMulti fusion logic).
 */
async function _runSinglePositionBacktest(opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles, profileContext = null) {
  const strategyKey = opts.strategyKey || "ADAPTIVE_FUSION";
  const startCapital = opts.capital || 1000;
  const profileActive = Boolean(
    profileContext?.active
    && profileContext.profile
    && normalizeStrategyKey(String(strategyKey || "").toUpperCase()) === "TREND_FOLLOWING"
  );
  const profile = profileActive ? profileContext.profile : null;
  if (profileActive) {
    if (!htfCandles?.length) {
      throw profileRejectionError("PROFILE_WARMUP", "weekly candles required for profile");
    }
    if (!opts.dailyCandles?.length) {
      throw profileRejectionError("PROFILE_REGIME_UNKNOWN", "daily candles required for D-1 regime");
    }
  }
  const tsCombo = resolveTsCombination(cfg);
  const tsCombinationMode = tsCombo.tsCombinationMode;
  const tsUseStructureGate = tsCombo.tsUseStructureGate;
  const tsUseVwapPrecision = tsCombo.tsUseVwapPrecision;
  const tsSelectedComponents = tsCombo.selectedComponents || cfg.selectedComponents;
  const mdCombo = resolveMdCombination(cfg);
  const bsCombo = resolveBsCombination(cfg);
  const mdSelectedComponents = mdCombo.selectedComponents || cfg.selectedComponents;
  const bsSelectedComponents = bsCombo.selectedComponents || cfg.selectedComponents;
  const raceSelected =
    (isTFKey(strategyKey) && tsSelectedComponents)
    || (isMRKey(strategyKey) && mdSelectedComponents)
    || (isBRKey(strategyKey) && bsSelectedComponents)
    || cfg.selectedComponents;
  const strategyDisplayName = resolveStrategyDisplayName(strategyKey, {
    ...cfg,
    selectedComponents: raceSelected,
    tsCombinationMode,
    mdCombinationMode: mdCombo.mdCombinationMode,
    bsCombinationMode: bsCombo.bsCombinationMode,
  });

  // TrendSurge/TF is a process singleton — reset directional state between runs
  // so a prior SHORT streak cannot contaminate the next backtest.
  if (typeof strategy.resetTrendState === "function") {
    strategy.resetTrendState();
  } else if (strategy._tf && typeof strategy._tf.resetTrendState === "function") {
    strategy._tf.resetTrendState();
  }

  // Per-strategy ablation counters — reset every run (umbrella resets ALL its
  // component racers). detectSignal below increments the active racer's OWN funnel.
  if (typeof strategy.resetAblation === "function") strategy.resetAblation();
  const ablComponentKey = resolveAblationStrategyKey(strategyKey, cfg);

  const indicators = calcIndicators(entryCandles, {
    emaFast: cfg.emaFast ?? 9,
    emaSlow: cfg.emaSlow ?? 21,
    emaTrend: cfg.emaTrend ?? 50,
    rsiPeriod: cfg.rsiPeriod ?? 14,
    atrPeriod: cfg.atrPeriod ?? 14,
  });

  // TREND_FOLLOWING declares an HTF → MTF → entry-TF stack.  Previously the
  // real backtest populated only the HTF arrays, so the entry evaluator always
  // fell back to an entry-TF Donchian channel.  Build the MTF layer from the
  // supplied entry candles and expose only the last completed MTF index per
  // entry bar; no forming MTF candle can leak into a signal.
  let tfMtfContext = null;
  if (isTFKey(strategyKey) && cfg.tfMtfLayerEnabled !== false && cfg.entryTf) {
    const tfTimeframe = resolveStrategyTimeframe("TREND_FOLLOWING", cfg.tradeType);
    const mtfInterval = cfg.tfMtfInterval
      || tfTimeframe?.middle
      || cfg.entryTf;
    tfMtfContext = buildTrendFollowingMtfContext(entryCandles, {
      entryInterval: cfg.entryTf,
      mtfInterval,
    });
    if (tfMtfContext?.candles?.length >= (cfg.donchianPeriod ?? 20) + 2) {
      const mtf = tfMtfContext.candles;
      indicators.closes15m = mtf.map(c => c.close);
      indicators.highs15m = mtf.map(c => c.high);
      indicators.lows15m = mtf.map(c => c.low);
      indicators.opens15m = mtf.map(c => c.open);
      indicators.volumes15m = mtf.map(c => c.volume || 0);
      indicators.atr15m = calcATR(
        indicators.highs15m,
        indicators.lows15m,
        indicators.closes15m,
        cfg.atrPeriod ?? 14,
      );
      indicators.donchian15m = calcDonchian(indicators.highs15m, indicators.lows15m, cfg.donchianPeriod ?? 20);
    } else {
      tfMtfContext = null;
    }
  }

  if (isSaKey(strategyKey) && opts.btcEntryCandles?.length) {
    const sym = String(opts.symbol || "").toUpperCase();
    if (sym && sym !== "BTCUSDT") {
      const aligned = alignBenchmarkCloses(entryCandles, opts.btcEntryCandles);
      if (aligned?.some((v) => v != null)) {
        indicators.btcCloses = aligned;
        indicators.benchmarkCloses = aligned;
      }
    }
  }

  // MEAN_REVERSION entry-TF ADX regime gate (MD-SUB-01)
  const isMeanReversion = isMRKey(strategyKey);
  if (isMeanReversion) {
    indicators.adx = calcADX(indicators.highs, indicators.lows, indicators.closes, 14).adx;
  }

  // MR regime filter (FIX-MR-01): precompute HTF indicators once for regime checks
  // per-bar (O(1) lookup). Live BotEngine computes these fresh per tick, but
  // backtest can cache since HTF data is static.
  let htfIndicators = null;

  // tfHtfLayerEnabled gates the whole TF Layer-1 path (injection + ADX gate) so
  // A/B harnesses can run a true control; default ON per TREND_FOLLOWING config defaults.
  const tfHtfLayer = isTFKey(strategyKey) && cfg.tfHtfLayerEnabled !== false;
  const needsHTF = isMeanReversion || tfHtfLayer;
  if (needsHTF && htfCandles?.length >= 30) {
    const htfCloses = htfCandles.map(c => c.close);
    const htfHighs  = htfCandles.map(c => c.high);
    const htfLows   = htfCandles.map(c => c.low);
    const htfOpens  = htfCandles.map(c => c.open);
    const htfTimestamps = htfCandles.map(c => c.timestamp ?? c.openTime ?? c.time ?? null);
    const htfAtrArr = calcATR(htfHighs, htfLows, htfCloses, 14);
    const htfAtrSma = calcSMA(htfAtrArr.filter(v => v != null), 20);
    // calcADX returns { adx, plusDI, minusDI } — keep only the adx ARRAY.
    // (First cut stored the whole object: adx[j] was then always undefined and
    // the fail-closed gate below skipped EVERY entry → 0 trades on all legs.)
    const htfAdx = calcADX(htfHighs, htfLows, htfCloses, 14).adx;
    htfIndicators = {
      emaFast: calcEMA(htfCloses, 9),
      emaSlow: calcEMA(htfCloses, 21),
      rsi: calcRSI(htfCloses, 14),
      atr: htfAtrArr,
      atrSma: htfAtrSma, // rolling SMA of ATR for ratio check
      adx: htfAdx,
      close: htfCloses,
      open: htfOpens,
      timestamps: htfTimestamps,
    };

    // (TrendFollowingStrategy.detectSignal reads closesHTF, emaFastHTF, emaMidHTF,
    // emaSlowHTF, adxHTF). Index alignment comes from config.htfIdx per bar — the
    // strategy's built-in ratio-12 mapping assumes 5m→1h and reads FUTURE bars on
    // the 15m→4h / 4h→1w legs (measured: PF 0.83 → 0.49 when misaligned).
    if (tfHtfLayer) {
      indicators.closesHTF = htfCloses;
      indicators.highsHTF = htfHighs;
      indicators.lowsHTF = htfLows;
      indicators.opensHTF = htfOpens;
      indicators.timestampsHTF = htfTimestamps;
      indicators.atrHTF = htfAtrArr;
      indicators.emaFastHTF = htfIndicators.emaFast;
      indicators.emaMidHTF = htfIndicators.emaSlow;
      indicators.emaSlowHTF = calcEMA(htfCloses, 50); // 50-bar EMA for HTF slow
      indicators.adxHTF = htfAdx;
    }
  }

  // Session VWAP (AUCTION_MARKET_THEORY) needs timestamps even when HTF layer is off.
  if (!indicators.timestamps) {
    indicators.timestamps = entryCandles.map(c => c.timestamp ?? c.openTime ?? c.time ?? null);
  }

  const htfPtr = htfCandles?.length
    ? buildHtfIndexPointer(entryCandles, htfCandles)
    : null;
  const htfTrendCache = new Map(); // htfIdx → trend string (recompute only on advance)
  let htfEmaFastArr = null;
  let htfEmaSlowArr = null;
  if (htfCandles?.length) {
    const htfCloses = htfCandles.map(c => c.close);
    htfEmaFastArr = calcEMA(htfCloses, cfg.htfEmaFast ?? 9);
    htfEmaSlowArr = calcEMA(htfCloses, cfg.htfEmaSlow ?? 21);
  }

  function htfTrendAt(i) {
    if (!htfPtr) return null;
    const j = htfPtr[i];
    if (htfTrendCache.has(j)) return htfTrendCache.get(j);
    const trend = htfEmaFastArr
      ? htfTrendAtIndex(j, htfCandles, htfEmaFastArr, htfEmaSlowArr, cfg)
      : detectHTFTrend(htfCandles.slice(0, j + 1), {
        htfEmaFast: cfg.htfEmaFast ?? 9,
        htfEmaSlow: cfg.htfEmaSlow ?? 21,
        sidewaysThresholdPct: cfg.sidewaysThresholdPct ?? 0.2,
      });
    htfTrendCache.set(j, trend);
    return trend;
  }

  // Pre-compute daily trend strength for regime gate (single-position engine)
  let dailyTrendCache = null;
  if (opts.dailyCandles?.length) {
    const dTrend = computeDailyTrendStrength({
      close: opts.dailyCandles.map(c => c.close),
      high: opts.dailyCandles.map(c => c.high),
      low: opts.dailyCandles.map(c => c.low),
    });
    // Causal mapping: date D is evaluated with the last closed daily candle,
    // not with D's final OHLC values (which are unavailable intraday).
    const dMap = new Map();
    for (let di = 1; di < opts.dailyCandles.length; di++) {
      dMap.set(new Date(opts.dailyCandles[di].timestamp).toISOString().split("T")[0], di - 1);
    }
    const dLast = new Date(opts.dailyCandles.at(-1).timestamp);
    dLast.setUTCDate(dLast.getUTCDate() + 1);
    dMap.set(dLast.toISOString().split("T")[0], opts.dailyCandles.length - 1);
    dailyTrendCache = { dailyTrend: dTrend, dateMap: dMap };
  }

  // ── Replay state (mirror BotEngine state used by _checkRiskGates) ──────────
  let capital = startCapital;
  const trades = [];
  const equity = [{ date: isoOf(entryCandles[0]), value: capital }];

  let position = null; // { side, entry, sl, tp, slDist, size, openIdx, component, marketCond }

  // truth `close > EMA9` on the breakout bar — it fires at the EXTENDED price and
  // parks the SL inside the retest zone (geometry diagnostic: edge only exists at
  // tight SL, and fee/R at 15m eats it). retestEntryEnabled converts the signal
  // into a resting limit `retestPullbackAtr × ATR` behind the signal close: fills
  // only if price pulls back (better entry, maker by construction), cancels after
  // retestTtlBars if the move runs away without a retest.
  let pendingOrder = null; // { side, limit, slDist, tpDist, expiresIdx, ... }
  let cooldownUntil = 0; // ms epoch
  let consecLoss = 0;
  let dayKey = null;
  let dailyTradeCount = 0;
  let dailyLoss = 0;
  let dailyStartCapital = capital;

  const maxConsecLoss = cfg.maxConsecLoss ?? 3;
  const maxTradesPerDay = cfg.maxTradesPerDay ?? 6;
  const maxDailyLossPct = cfg.maxDailyLossPct ?? 0.03;
  // Per-leg atrMinMult/atrMaxMult (typeOverrides[tradeType]) override the
  // absolute floor so each TF gets its own band. runMultiTypeBacktest already
  // spreads the override onto cfg.atrMinMult; this lookup makes the resolution
  // explicit and safe even if a full (un-spread) config reaches this engine.
  const legAtrOv = cfg.typeOverrides?.[cfg.tradeType] || {};
  const atrMinPct = legAtrOv.atrMinMult ?? cfg.atrMinMult ?? 0;
  const atrMaxPct = legAtrOv.atrMaxMult ?? cfg.atrMaxMult ?? Infinity;

  // atrGateRelative is a PER-LEG flag (typeOverrides[tradeType].atrGateRelative) —
  // read it off legAtrOv (already resolved above), falling back to top-level cfg
  // for callers that flattened it there. Previously this read cfg.atrGateRelative
  // only, which is never set at top level, permanently disabling the relative gate.
  // Band defaults 0.4–4.0 mirror strategyDefaults DEFAULT_LEG_TYPE_OVERRIDES.Scalping
  // (the SSOT the flattened via-api config carries) so backtest == dry-run == live.
  const legAtrGateRelative = legAtrOv.atrGateRelative ?? cfg.atrGateRelative ?? false;
  const atrBaseline = legAtrGateRelative === true ? buildAtrBaseline(indicators.atr) : null;
  const atrRelMin = legAtrOv.atrRelMin ?? cfg.atrRelMin ?? 0.4;
  const atrRelMax = legAtrOv.atrRelMax ?? cfg.atrRelMax ?? 4.0;
  const cooldownMs = (cfg.cooldownAfterLoss ?? 0) * 60000;
  const higherTf = cfg.higherTf ?? null;

  const warmup = Math.max(cfg.emaSlow ?? 21, cfg.atrPeriod ?? 14, 30) + 2;
  const totalBars = entryCandles.length;
  const progressEvery = Math.max(500, Math.floor(totalBars / 100));

  // Gate funnel — counts WHY candles don't become trades (diagnose 0-trade runs).
  const diag = {
    barsEvaluated: 0, htfUnknownSkip: 0, signalNull: 0, htfDirBlock: 0,
    cooldownBlock: 0, consecLossBlock: 0, maxTradesBlock: 0, dailyLossBlock: 0,
    atrGateBlock: 0, validateBlock: 0, sessionBlock: 0, feeEdgeBlock: 0, opened: 0,
  };

  // Opt-in profile state (only present when a profile is active; legacy runs
  // keep diag/meta/trades byte-identical).
  const profileWeekly = profileActive ? computeWeeklyIndicators(htfCandles) : null;
  const profileWeeklyAdxMin = profileActive
    ? Math.max(cfg.adxMinStrength ?? 0, profile.weeklyAdxMin)
    : null;
  if (profileActive) {
    diag.profileEvaluated = 0;
    diag.profileReady = 0;
    diag.profileRejections = {};
  }
  const recordProfileRejection = (reasonCode) => {
    if (!profileActive || !reasonCode) return;
    diag.profileRejections[reasonCode] = (diag.profileRejections[reasonCode] || 0) + 1;
  };

  // SL+ Trailing Partial Take Profit (mirrors BotEngine._checkSLPlusMilestones).
  // BREAKOUT_RETEST Sprint 14 QA: prefer full TP; if partial forced, first take ≤33%.
  const brPartialCap = isBRKey(strategyKey);
  const tpModeCfg = cfg.tpMode ?? "full";
  const slPlusEnabled = tpModeCfg === "partial" && (cfg.slPlusEnabled ?? true);
  const slPlusPartial1Pct = cfg.slPlusPartial1Pct ?? (brPartialCap ? 0.33 : 0.40);
  const slPlusPartial2Pct = cfg.slPlusPartial2Pct ?? 0.275;
  // Ladder trigger R-multiples, per-leg tunable via typeOverrides (cfg here is
  // the per-type merged config). Mirrors the multi-position engine — the knob
  // was added there first and this single-position engine (the one TREND_FOLLOWING/MEAN_REVERSION
  // actually run through) kept the hardcoded 1.0/2.0, silently ignoring it.
  const slPlusM1R = cfg.slPlusM1R ?? 1.0;
  const slPlusM2R = cfg.slPlusM2R ?? 2.0;
  const slPlusBeOffsetR = Number.isFinite(cfg.slPlusBeOffsetR) ? cfg.slPlusBeOffsetR : 0.3;

  function checkPartialMilestones(c, exitIdx) {
    if (!slPlusEnabled || !position || position.remainingSize <= 0) return;
    const R = position.R;
    if (!Number.isFinite(R) || R <= 0) return;

    const favorableExtreme = position.side === "LONG" ? c.high : c.low;
    const gain = position.side === "LONG" ? favorableExtreme - position.entry : position.entry - favorableExtreme;
    const rMult = gain / R;

    const partialAt = (price, size, reason, newSL) => {
      let px = price;
      const useMaker = cfg.makerEntry === true || position.makerEntry === true;
      const makerRate = cfg.makerFeeRate ?? 0.0002;
      if (slip && !useMaker) px = position.side === "LONG" ? px * (1 - slip) : px * (1 + slip);
      const grossPnl = position.side === "LONG" ? (px - position.entry) * size : (position.entry - px) * size;
      const entryFeeRate = useMaker ? makerRate : feeRate;
      const exitFeeRate = useMaker ? makerRate : feeRate;
      const fee = entryFeeRate * position.entry * size + exitFeeRate * px * size;
      const pnl = grossPnl - fee;
      capital += pnl;
      position.remainingSize -= size;
      position.slCurrent = newSL;
      trades.push(withBacktestEntryContext({
        date: isoOf(c),
        openTime: isoOf(entryCandles[position.openIdx]),
        closeTime: isoOf(c),
        side: position.side,
        strategy: strategyKey,
        component: position.component,
        marketCond: position.marketCond,
        entry: position.entry,
        exit: px,
        sl: position.sl,
        tp: position.tp,
        size,
        grossPnl,
        fee,
        pnl,
        pnlPct: (pnl / (position.entry * size)) * 100,
        plannedRR: position.plannedRR,
        confidence: position.confidence ?? null,
        atr: position.atr ?? null,
        entryRsi: position.entryRsi ?? null,
        htfTrend: position.htfTrend ?? null,
        dailyRegime: position.dailyRegime ?? null,
        entryMeta: position.entryMeta ?? null,
        ...(position.profile || {}),
        reason,
        result: pnl > 0 ? "win" : "loss",
        isPartial: true,
      }, position, strategyKey, position.strategyLabel || strategyDisplayName));
    };

    // Milestone 1: +slPlusM1R → partial (or 0% = BE-trail), SL → entry±beOff*R.
    // Default beOff=0.3 (VAULT); Wyckoff Scalping uses 0 (true BE) via cfg.slPlusBeOffsetR.
    // p1≥1 (or size≈remaining) = full bank at m1R as maker TP (no runner).
    if (!position.m1 && rMult >= slPlusM1R) {
      position.m1 = true;
      const partial = Math.min(position.originalSize * slPlusPartial1Pct, position.remainingSize);
      const newSL = position.side === "LONG"
        ? position.entry + slPlusBeOffsetR * R
        : position.entry - slPlusBeOffsetR * R;
      const px = position.entry + (position.side === "LONG" ? slPlusM1R * R : -slPlusM1R * R);
      if (partial > 0 && partial >= position.remainingSize * 0.999) {
        closePosition(px, "TP", exitIdx);
        position.remainingSize = 0;
        return;
      } else if (partial > 0 && partial < position.remainingSize) {
        partialAt(px, partial, "Partial_1R", newSL);
      } else {
        position.slCurrent = newSL;
      }
    }

    // Milestone 2: +slPlusM2R → partial 27.5% of ORIGINAL (capped to 90% of remaining), SL → +1R
    if (position.m1 && !position.m2 && rMult >= slPlusM2R && position.remainingSize > 0) {
      position.m2 = true;
      const fromOriginal = position.originalSize * slPlusPartial2Pct;
      const partial = Math.min(fromOriginal, position.remainingSize * 0.90);
      const newSL = position.side === "LONG" ? position.entry + R : position.entry - R; // +1R
      if (partial > 0 && partial < position.remainingSize) {
        partialAt(position.entry + (position.side === "LONG" ? slPlusM2R * R : -slPlusM2R * R), partial, "Partial_2R", newSL);
      } else {
        position.slCurrent = newSL;
      }
    }

    // Milestone 3: +3R → log-only marker, no partial (mirrors live)
    if (position.m1 && position.m2 && !position.m3 && rMult >= 3.0) {
      position.m3 = true;
    }
  }

  function closePosition(exitPrice, reason, exitIdx) {

    // entry limit → maker; TP limit → maker (no slip); SL/time market → taker (slip).
    const compOv = cfg.typeOverrides?.[position.component] || {};
    const useMaker = compOv.makerEntry === true || cfg.makerEntry === true;
    const makerRate = cfg.makerFeeRate ?? 0.0002;
    const isLimitExit = reason === "TP";
    const closeSize = position.remainingSize;

    let px = exitPrice;
    if (slip && !(useMaker && isLimitExit)) {
      px = position.side === "LONG" ? px * (1 - slip) : px * (1 + slip);
    }
    const grossPnl = position.side === "LONG"
      ? (px - position.entry) * closeSize
      : (position.entry - px) * closeSize;
    const entryFeeRate = useMaker ? makerRate : feeRate;
    const exitFeeRate  = (useMaker && isLimitExit) ? makerRate : feeRate;
    const fee = entryFeeRate * position.entry * closeSize + exitFeeRate * px * closeSize;
    const openTs = entryCandles[position.openIdx]?.timestamp ?? 0;
    const closeTs = entryCandles[exitIdx]?.timestamp ?? 0;
    const funding = estimateFundingCost(
      position.entry, closeSize, openTs, closeTs,
      cfg.simulateFunding !== false && feeRate > 0,
      cfg.fundingRate8h ?? FUNDING_RATE_8H
    );
    const pnl = grossPnl - fee - funding;
    capital += pnl;

    let feeOut = fee;
    if (feeRate > 0 && closeSize > 0 && feeOut === 0) {
      feeOut = feeRate * (position.entry + px) * closeSize;
    }

    if (pnl < 0) {
      consecLoss += 1;
      dailyLoss += Math.abs(pnl);
      cooldownUntil = (entryCandles[exitIdx].timestamp ?? 0) + cooldownMs;
    } else {
      consecLoss = 0;
    }

    const closeTime = isoOf(entryCandles[exitIdx]);
    const holdHours = holdHoursBetween(openTs, closeTs);
    const excursions = computeExcursionFields(position, px);
    trades.push(withBacktestEntryContext({
      date: closeTime, // display field (FE trade table reads t.date) — close-bar date
      openTime: isoOf(entryCandles[position.openIdx]),
      closeTime,
      side: position.side,
      strategy: strategyKey,
      component: position.component,
      marketCond: position.marketCond,
      entry: position.entry,
      exit: px,
      sl: position.sl,
      tp: position.tp,
      size: closeSize,
      grossPnl,
      fee: feeOut,
      funding,
      pnl,
      pnlPct: closeSize > 0 ? (pnl / (position.entry * closeSize)) * 100 : 0,
      plannedRR: position.plannedRR,
      confidence: position.confidence ?? null,
      atr: position.atr ?? null,
      entryRsi: position.entryRsi ?? null,
      htfTrend: position.htfTrend ?? null,
      dailyRegime: position.dailyRegime ?? null,
      entryMeta: position.entryMeta ?? null,
      holdHours,
      fundingRateAtEntry: position.fundingRateAtEntry ?? null,
      fundingForecast24h: position.fundingForecast24h ?? null,
      mfe: excursions.mfe,
      mae: excursions.mae,
      mfePercent: excursions.mfePercent,
      maePercent: excursions.maePercent,
      exitEfficiency: excursions.exitEfficiency,
      ...(position.profile || {}),
      reason,
      result: pnl > 0 ? "win" : "loss",
      isPartial: false,
    }, position, position.winningComponent || strategyKey, position.strategyLabel || strategyDisplayName));
    position = null;
  }

  for (let i = warmup; i < entryCandles.length; i++) {
    // Abort + progress + event-loop yield (BT-FIX parity with the multi-position
    // path). Without these, a large 5m/15m dataset (TF/MR) runs the whole loop
    // SYNCHRONOUSLY → blocks Node's single thread → job-status polls hang → the
    // FE aborts at ~10s → "Request timed out".
    if (opts.abortSignal?.aborted) break;
    if (i % progressEvery === 0 && opts.onProgress) {
      opts.onProgress(Math.round(i / totalBars * 100), i, totalBars);
    }
    const yieldEvery = totalBars > 20_000 ? 250 : 500;
    if (i % yieldEvery === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const c = entryCandles[i];
    const price = c.close;
    const atr = scalarIndicator(indicators.atr[i], { min: 0, max: 1e9 });
    if (atr == null || price == null) {
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }

    // Daily counters reset (UTC day) — mirror BotEngine daily roll.
    const dk = (isoOf(c) || "").slice(0, 10);
    if (dk !== dayKey) {
      dayKey = dk;
      dailyTradeCount = 0;
      dailyLoss = 0;
      dailyStartCapital = capital;
      // Daily reset: live BotEngine's maxConsecLoss means "stop trading HARI INI"
      // (state resets each day). Without this reset the single-position engine
      // blocked a strategy FOREVER after one bad streak — e.g. BREAKOUT_RETEST stopped
      // trading after 3 straight SLs in week 1 of a 12-month run.
      consecLoss = 0;
    }

    // ── 1. Manage open position FIRST (intrabar SL/TP, SL checked first) ─────
    if (position) {
      updatePositionExcursions(position, c);
      checkPartialMilestones(c, i);
    }
    if (position) {
      const stopLevel = position.slCurrent;
      const hitSL = position.side === "LONG" ? c.low <= stopLevel : c.high >= stopLevel;
      const hitTP = position.side === "LONG" ? c.high >= position.tp : c.low <= position.tp;

      let hitMeanExit = false;
      if (isSaKey(strategyKey) && cfg.mdSaExitAtMean !== false) {
        const exitZ = cfg.mdSaExitZ ?? 0.4;
        const zNow = computeStatisticalArbitrageZ({
          closes: indicators.closes,
          vwap: indicators.vwap,
          benchmarkCloses: indicators.benchmarkCloses || indicators.btcCloses,
          lastIdx: i,
          config: cfg,
        });
        if (zNow != null && Math.abs(zNow) <= exitZ) {
          hitMeanExit = true;
          closePosition(price, "MEAN_EXIT", i);
        }
      }

      // typeOverrides[tradeLeg].maxHoldHours (was Scalping-only/scalpingMaxHoldHours;
      // TREND_FOLLOWING forensics showed >=24h-underwater positions accounted for -76.8 of the
      // -230.8 net loss on the Intraday/Swing legs — a hung thesis is a dead thesis).
      // Exit at market price if time exceeded to prevent slot-blocking.
      let hitTimeStop = false;
      const tradeLeg = resolvePositionTradeLeg(position, cfg);
      const holdOv = cfg.typeOverrides?.[tradeLeg] || {};
      const maxHoldHours = holdOv.maxHoldHours
        ?? holdOv.scalpingMaxHoldHours
        ?? holdOv.swingMaxHoldHours
        ?? (tradeLeg === "Scalping" ? cfg.maxHoldHours : undefined);
      // MEAN_EXIT / partial close may null `position` mid-block — guard before
      // TIME_STOP (W4-W5 SA Swing walk-forward crashed on position.openIdx here).
      if (position && maxHoldHours) {
        const openTs = entryCandles[position.openIdx]?.timestamp ?? 0;
        const holdMs = (c.timestamp ?? 0) - openTs;
        const maxHoldMs = maxHoldHours * 3600 * 1000;
        if (holdMs > maxHoldMs) {
          hitTimeStop = true;
          closePosition(price, "TIME_STOP", i);  // exit at market price
        }
      }

      if (position && !hitTimeStop && !hitMeanExit) {
        if (hitSL) closePosition(stopLevel, position.m1 ? "SL_TRAIL" : "SL", i);
        else if (hitTP) closePosition(position.tp, "TP", i);
      }
    }

    if (position) { // still open → no new entry
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }


    if (pendingOrder) {
      if (i > pendingOrder.expiresIdx) {
        pendingOrder = null; // move ran away without a retest — no chase
      } else {
        const touched = pendingOrder.side === "LONG"
          ? c.low <= pendingOrder.limit
          : c.high >= pendingOrder.limit;
        if (touched) {
          const entry = pendingOrder.limit; // limit fill — no slippage, maker
          const size = (capital * pendingOrder.riskPerTrade) / pendingOrder.slDist;
          const openSl = pendingOrder.side === "LONG" ? entry - pendingOrder.slDist : entry + pendingOrder.slDist;
          position = {
            side: pendingOrder.side,
            entry,
            sl: openSl,
            tp: pendingOrder.side === "LONG" ? entry + pendingOrder.tpDist : entry - pendingOrder.tpDist,
            slDist: pendingOrder.slDist,
            size,
            openIdx: i,
            component: pendingOrder.component,
            tradeType: pendingOrder.tradeType ?? resolvePositionTradeLeg(pendingOrder, cfg),
            marketCond: pendingOrder.marketCond,
            plannedRR: pendingOrder.plannedRR,
            confidence: pendingOrder.confidence,
            atr: pendingOrder.atr ?? null,
            entryRsi: pendingOrder.entryRsi ?? null,
            htfTrend: pendingOrder.htfTrend ?? null,
            dailyRegime: pendingOrder.dailyRegime ?? null,
            entryMeta: pendingOrder.entryMeta ?? null,
            tfSnapshot: pendingOrder.tfSnapshot,
            strategyLabel: pendingOrder.strategyLabel || strategyDisplayName,
            winningComponent: pendingOrder.winningComponent || pendingOrder.component,
            // Sprint 14/15 ML enrichments carried on the pending order
            ...Object.fromEntries(
              ["bbSqueezeWidthAtr", "breakoutVolumeRatio", "retestDepthAtr",
                "rejectionWickPct", "consolidationBars", "breakoutCandleAtr",
                "bbWidth", "volumeRatio", ...ALL_ML_ENRICH_KEYS]
                .map((k) => [k, pendingOrder[k] ?? null])
            ),
            R: pendingOrder.slDist,
            slCurrent: openSl,
            remainingSize: size,
            originalSize: size,
            m1: false, m2: false, m3: false,
            ...initPositionExcursions(),
          };
          pendingOrder = null;
          dailyTradeCount += 1;
          diag.opened += 1;
          // Same-bar stop-through: if the retest bar keeps going past the SL,
          // the fill and the stop both happen inside this bar (conservative).
          const sbSL = position.side === "LONG" ? c.low <= position.sl : c.high >= position.sl;
          if (sbSL) closePosition(position.sl, "SL", i);
          equity.push({ date: isoOf(c), value: round2(capital) });
          continue; // filled (or filled+stopped) this bar — no fresh signal eval
        }
      }
    }

    diag.barsEvaluated += 1;

    // ── 2. Market conditions (mirror AdaptiveStrategyEngine._tick step 4) ───
    const emaF = indicators.emaFast?.[i];
    const emaS = indicators.emaSlow?.[i];
    const volatility = atr && price ? (atr / price) * 100 : 1.0;
    const emaDelta = emaS > 0 ? Math.abs(emaF - emaS) / emaS : 0;
    const trendStrength = Math.min(emaDelta * 50, 1.0);

    // ── 3. HTF trend + fail-closed (mirror step 6b/6c) ──────────────────────
    const htfTrend = htfTrendAt(i);
    if (higherTf && htfTrend === "UNKNOWN" && requiresHtfFailClosed(strategyKey)) {
      diag.htfUnknownSkip += 1;
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }

    // ── 4. REAL signal detection (same call signature live uses) ────────────
    const entryDate = new Date(c.timestamp).toISOString().split("T")[0];
    const dailyRegime = dailyTrendCache ? getRegimeForDate(entryDate, dailyTrendCache) : "UNKNOWN";

    // Opt-in profile preflight: closed-weekly data/ADX/direction + D−1 daily
    // transition + ATR validity/volatility. Same helpers the planner uses, and
    // the single weeklyAdx value is carried into the signal + planner metadata.
    let profilePreflight = null;
    if (profileActive) {
      diag.profileEvaluated += 1;
      const jWeek = htfPtr ? ((htfPtr[i] ?? 0) - 1) : -1;
      const weekly = weeklyValuesAtIndex(profileWeekly, jWeek);
      const dailyDetail = dailyTrendCache
        ? getDailyRegimeDetailsForDate(entryDate, dailyTrendCache)
        : null;
      const dailyInput = mapDailyDetailToProfileInput(dailyDetail);
      let preReason = null;
      if (jWeek < 0) preReason = "PROFILE_WARMUP";
      if (!preReason) preReason = checkWeeklyBtcData(profile, weekly);
      if (!preReason) {
        const weeklyDirection = classifyWeeklyBtcDirection(weekly);
        if (!weeklyDirection) preReason = "PROFILE_WEEKLY_TREND_MISMATCH";
      }
      if (!preReason) {
        preReason = checkDailyBtcTransition(profile, dailyInput.dailyStrengthD1, dailyInput);
      }
      if (!preReason) preReason = checkAtrVolatilityGate(profile, atr, price);
      if (preReason) {
        recordProfileRejection(preReason);
        equity.push({ date: isoOf(c), value: round2(capital) });
        continue;
      }
      profilePreflight = { jWeek, weekly, dailyInput };
    }

    const signal = strategy.detectSignal(indicators, i, {
      ...cfg,
      balance: capital,
      volatility,
      trend_strength: trendStrength,
      htfTrend,
      maxEntryExtensionATR: cfg.maxEntryExtensionATR,
      afRejectOnDissent: cfg.afRejectOnDissent,
      afMinVotes: cfg.afMinVotes,
      afMinComponentConfidence: cfg.afMinComponentConfidence,
      afMinAggregateConfidence: cfg.afMinAggregateConfidence,
      pairTier: cfg.pairTier,
      tierOverrides: cfg.tierOverrides,

      regimeDetection: cfg.regimeDetection,
      typeOverrides: cfg.typeOverrides,

      // at the HTF bar still FORMING at entry bar i — its close/EMA are future info,
      // so Layer 1 reads the previous (closed) bar. -1 when no closed bar yet →
      // strategy degrades to entry-TF fallback for the warmup bars.
      htfIdx: tfHtfLayer && htfPtr ? Math.max((htfPtr[i] ?? 0) - 1, -1) : undefined,
      mtfIdx: tfMtfContext?.indexByEntry?.[i],

      // Sprint 12 TS race — selectedComponents = active racers; gate flags only
      // apply when tsCombinationMode is "gate"/"hybrid".
      tsCombinationMode,
      tsUseStructureGate,
      tsUseVwapPrecision,
      marketStructure: cfg.marketStructure,
      volumeProfile: cfg.volumeProfile,
      vwapAtrMult: cfg.vwapAtrMult,
      selectedComponents: raceSelected || cfg.selectedComponents,
      tsActiveRacers: tsCombo.selectedComponents || cfg.tsActiveRacers,
      mdCombinationMode: mdCombo.mdCombinationMode,
      mdActiveRacers: mdCombo.mdActiveRacers || cfg.mdActiveRacers,
      bsCombinationMode: bsCombo.bsCombinationMode,
      bsActiveRacers: bsCombo.bsActiveRacers || cfg.bsActiveRacers,
      afEnabledComponents: cfg.afEnabledComponents || cfg.selectedComponents,
      // LIQUIDATION_SQUEEZE optional exchange overlays (fail-open when absent)
      funding: cfg.funding ?? indicators.funding?.[i] ?? null,
      fundingRate: cfg.fundingRate ?? indicators.fundingRate?.[i] ?? null,
      oiHistory: cfg.oiHistory || indicators.oiHistory || null,
      timestamps: indicators.timestamps,

      // 2026-07-08: these three were dead knobs on TREND_FOLLOWING — the strategy class
      // is a server-startup SINGLETON (new TrendSurgeUmbrella(), no per-request
      // config), so its internal `this.config.adxMinStrength`/`minVolRatio`
      // reads were frozen at the constructor defaults (25 / whatever ships)
      // forever, regardless of what legacyStrategies.js or the FE configured.
      // Symptom found in the AF-SCALP-24 sweep: testing ADX20 produced results
      // IDENTICAL to ADX25 (the stale inner gate silently floored it) — invisible
      // only because the shipped default (30) happens to exceed the stale one.
      donchianPeriod: cfg.donchianPeriod,
      adxMinStrength: profileActive ? profileWeeklyAdxMin : cfg.adxMinStrength,
      minVolRatio: cfg.minVolRatio,
      dailyRegime,
    });
    if (!signal) { diag.signalNull += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }

    const entryMeta = resolveEnrichedSignalMeta(strategy, strategyKey);
    const tradeTier = cfg.tradeType || entryMeta?.component || entryMeta?.winningComponent || null;
    const sessionGateFlags = resolveSmcSessionGateFlags({ ...cfg, typeOverrides: cfg.typeOverrides }, tradeTier);
    const sessionGate = checkNoTradeSessionGate({
      timestamp: c.timestamp,
      noTradeSessions: sessionGateFlags.noTradeSessions,
      enabled: sessionGateFlags.smcSessionFilter,
      tradeTier,
      strategyKey,
    });
    if (!sessionGate.ok) {
      diag.sessionBlock += 1;
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }

    // last CLOSED HTF bar (htfPtr[i] is the forming bar — lookahead). Fail-closed:
    // adx null (warmup) or no closed bar yet → skip entry, never "assume strong".
    if (tfHtfLayer && htfIndicators?.adx && htfPtr) {
      const j = (htfPtr[i] ?? 0) - 1;
      let adxVal;
      let adxMin;
      if (profileActive) {
        // Profile: one closed-weekly ADX value, effective floor max(25, config);
        // never softened to 20 for 1w.
        adxVal = profilePreflight?.weekly?.weeklyAdx ?? null;
        adxMin = profileWeeklyAdxMin;
      } else {
        adxVal = j >= 0 && j < htfIndicators.adx.length ? htfIndicators.adx[j] : null;
        // Weekly ADX ≥ 30 is rare; soft-cap when HTF is 1w so Swing legs can fire.
        // Per-leg typeOverrides.Swing.adxMinStrength (20) also merges into cfg.
        adxMin = cfg.adxMinStrength ?? 25;
        const htfLabel = String(higherTf || cfg.higherTf || "").toLowerCase();
        if (htfLabel === "1w" || htfLabel === "1d") {
          adxMin = Math.min(adxMin, 20);
        }
      }
      if (adxVal == null || adxVal < adxMin) {
        diag.adxHTFGate = (diag.adxHTFGate || 0) + 1;
        if (profileActive) recordProfileRejection("PROFILE_WEEKLY_ADX_LOW");
        equity.push({ date: isoOf(c), value: round2(capital) });
        continue;
      }
    }

    // Apply daily regime gate — block momentum strategies during chop, reduce size for structure
    const isMR = isMRKey(strategyKey);
    const regimeResult = applyRegimeGate({
      signal,
      strategyKey,
      regime: dailyRegime,
      riskPerTrade: cfg.riskPerTrade ?? 0.01,
      // Mean Reversion is a fade model: a confirmed daily trend is a
      // no-trade regime, not a full-size regime. Keep the override explicit
      // so other strategy families retain their existing behaviour.
      blockStrongTrend: isMR && cfg.mrBlockStrongTrend !== false,
      blockTransition: isMR && cfg.mrBlockTransition === true,
      mrChopRiskMultiplier: cfg.mrChopRiskMultiplier,
      mrTransitionRiskMultiplier: cfg.mrTransitionRiskMultiplier,
    });
    if (!regimeResult.allow) { equity.push({ date: isoOf(c), value: round2(capital) }); continue; }

    // days (default gate only blocks CHOP; the 0.5-0.8 transition band still
    // bled through in every chop month: Feb, then Jun 2026).
    if (!profileActive && cfg.tfRequireStrongTrend && dailyTrendCache && dailyRegime !== "STRONG_TREND") {
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }
    const adjustedRiskPerTrade = regimeResult.riskPerTrade;

    // ── 5. HTF directional block (mirror step 7a) — REQUIRED_ALIGN only ───
    if (requiresHtfDirectionalBlock(strategyKey)) {
      if (signal === "LONG" && htfTrend === "BEARISH") { diag.htfDirBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
      if (signal === "SHORT" && htfTrend === "BULLISH") { diag.htfDirBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    }

    // ── 5b. MEAN_REVERSION regime gate (REGIME_GATE — mirror BotEngine MR filter)
    if (isMR && htfIndicators && htfPtr) {
      // htfPtr points at the HTF candle that is forming at entry time. The
      // MR filter must consume the preceding closed candle, otherwise its
      // final close/EMA/RSI leaks future information into the backtest.
      const j = (htfPtr[i] ?? 0) - 1;
      if (j >= 0 && j < htfIndicators.emaFast.length) {
        // Assemble HTF data at bar j (aligned to entry bar i via htfPtr)
        const lastNonNull = (arr) => { for (let k = arr.length - 1; k >= 0; k--) if (arr[k] != null) return arr[k]; return null; };
        const htfDataAtJ = {
          emaFast: htfIndicators.emaFast[j],
          emaSlow: htfIndicators.emaSlow[j],
          rsi: htfIndicators.rsi[j],
          close: htfIndicators.close[j],
          atr: htfIndicators.atr[j],
          atrBaseline: htfIndicators.atrSma ?? lastNonNull(htfIndicators.atr.slice(0, j)),
        };
        const mrCheck = meanReversionRegimeFilter({
          direction: signal,
          htfData: htfDataAtJ,
          blockStrongTrend: cfg.mrBlockStrongTrend !== false,
        });
        if (!mrCheck.allowed) {
          diag.htfDirBlock += 1;
          equity.push({ date: isoOf(c), value: round2(capital) });
          continue;
        }
      }
    }

    // ── 6. Risk gates (mirror BotEngine._checkRiskGates) ────────────────────
    const nowMs = c.timestamp ?? 0;
    if (cooldownUntil && nowMs < cooldownUntil) { diag.cooldownBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    if (consecLoss >= maxConsecLoss) { diag.consecLossBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    if (dailyTradeCount >= maxTradesPerDay) { diag.maxTradesBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    const dailyBase = dailyStartCapital || capital;
    // Include floating loss on open position (live BotEngine._checkRiskGates parity)
    let floatingLoss = 0;
    if (position) {
      const sz = position.remainingSize ?? position.size ?? 0;
      const u = position.side === "LONG"
        ? (price - position.entry) * sz
        : (position.entry - price) * sz;
      if (u < 0) floatingLoss = Math.abs(u);
    }
    if (dailyBase > 0 && (dailyLoss + floatingLoss) / dailyBase >= maxDailyLossPct) { diag.dailyLossBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    const atrPct = (atr / price) * 100;
    if (!profileActive) {
      if (atrBaseline) {
        const base = atrBaseline[i];
        const rel = base > 0 ? atr / base : 1;
        if (rel < atrRelMin || rel > atrRelMax) { diag.atrGateBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
        if (legAtrOv.atrMinMult != null && legAtrOv.atrMinMult > 0 && atrPct < legAtrOv.atrMinMult) {
          diag.atrGateBlock += 1;
          equity.push({ date: isoOf(c), value: round2(capital) });
          continue;
        }
      } else if (atrPct < atrMinPct || atrPct > atrMaxPct) { diag.atrGateBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    }

    // ── 7. validateEntry (mirror step 9) ────────────────────────────────────
    const meta = entryMeta;
    if (typeof strategy.validateEntry === "function") {
      try {
        const legName = meta?.component || meta?.winningComponent;
        const legOverride = legName ? (cfg.typeOverrides?.[legName] || {}) : {};
        const baselineNow = atrBaseline?.[i] ?? null;
        const validateConfig = profileActive
          ? {
              ...cfg,
              ...legOverride,
              _atrBaseline: null,
              atrBaseline: null,
              atrGateRelative: false,
              atrMinMult: profile.atrMinPct,
              atrMaxMult: Infinity,
            }
          : {
              ...cfg,
              ...legOverride,
              _atrBaseline: baselineNow,
              atrBaseline: baselineNow,
            };
        const v = strategy.validateEntry(price, atr, c.volume, indicators.volSMA?.[i] || 0, validateConfig);
        if (v && v.valid === false) { diag.validateBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
      } catch { /* degrade open — same as live */ }
    }

    // ── 8. Component-aware SL/TP (mirror step 11d) ──────────────────────────
    const tradeLabel = resolveTradeDisplayName(strategyKey, cfg, meta, strategyDisplayName);
    // Freeze signal-time inputs here. A later retest fill must not update them.
    const entryInterval = intervalToMs(cfg.entryTf);
    const tfSnapshot = tfHtfLayer ? {
      decisionAt: entryInterval && Number.isFinite(c.timestamp) ? new Date(c.timestamp + entryInterval).toISOString() : null,
      htfAdx: profilePreflight?.weekly?.weeklyAdx ?? htfIndicators?.adx?.[(htfPtr?.[i] ?? 0) - 1] ?? null,
      volumeRatio: indicators.volSMA?.[i] > 0 ? c.volume / indicators.volSMA[i] : null,
    } : null;
    const tradeLeg = meta?.tradeType
      || (TRADE_LEG_NAMES.has(meta?.component) ? meta.component : null)
      || cfg.tradeType
      || null;
    let slDist, tpDist, component = "B", marketCond = null, plannedRR, confidence = null;
    let profileTradeMeta = null;
    const pairSlMult = cfg.pairSlMultiplier || 1; // STABLE/VOLATILE tier adjustment
    let brEnrich = {};
    let mlEnrich = {};
    if (profileActive) {
      const makerForPlan = cfg.makerEntry === true || cfg.entryMode === "maker";
      const plan = planSwingBtcProfile({
        profileId: profileContext.profileId,
        profileVersion: profileContext.profileVersion,
        profileEnabled: true,
        symbol: profileContext.canonicalSymbol || opts.symbol || opts.config?.symbol || cfg.symbol,
        strategyKey,
        tradeType: "Swing",
        activeTypes: ["Swing"],
        side: signal,
        signalAt: c.timestamp,
        signalClosed: true,
        signalClose: price,
        entryPrice: price,
        atr4h: atr,
        weeklyAdx: profilePreflight.weekly.weeklyAdx,
        weeklyClose: profilePreflight.weekly.weeklyClose,
        weeklyEma9: profilePreflight.weekly.weeklyEma9,
        weeklyEma21: profilePreflight.weekly.weeklyEma21,
        weeklyEma50: profilePreflight.weekly.weeklyEma50,
        weeklyBars: profilePreflight.weekly.weeklyBars,
        weeklyClosed: true,
        dailyStrengthD1: profilePreflight.dailyInput.dailyStrengthD1,
        dailyWarmup: profilePreflight.dailyInput.dailyWarmup,
        dailyStale: profilePreflight.dailyInput.dailyStale,
        volume: indicators.volumes?.[i],
        volumeSMA: indicators.volSMA?.[i],
        equity: capital,
        baseRiskFraction: profileContext.baseRiskFraction,
        transitionMultiplier: profileContext.transitionMultiplier,
        effectiveRiskFraction: profileContext.effectiveRiskFraction,
        contract: profileContext.contract ?? opts.contract ?? cfg.contract ?? null,
        perSideFee: makerForPlan ? (cfg.makerFeeRate ?? 0.0002) : feeRate,
        perSideSlippage: slip,
        minEdgeFeeMultiple: profileContext.minEdgeFeeMultiple,
        managementMode: profileContext.managementMode,
        enforceAtrMinPct: true,
      });
      if (plan.status !== "READY") {
        recordProfileRejection(plan.reasonCode);
        equity.push({ date: isoOf(c), value: round2(capital) });
        continue;
      }
      diag.profileReady += 1;
      slDist = plan.stopDistance;
      tpDist = plan.tpDistance;
      plannedRR = plan.plannedRR;
      component = meta
        ? resolveWinningComponentKey(meta, strategy, strategyKey)
        : component;
      marketCond = meta?.marketCond ?? null;
      confidence = meta
        ? (meta.gradedScore ?? meta.componentConfidence ?? meta.aggregateConfidence ?? null)
        : null;
      brEnrich = extractBsBrEnrichment(meta);
      mlEnrich = extractStrategyMlEnrichment(meta);
      profileTradeMeta = buildSwingBtcProfileMetadata(plan, profileContext);
    } else if (meta && typeof strategy.calculateRiskConfig === "function") {

      // Backtest passes full type names (Scalping/Intraday/Swing), not legacy A/B/C
      const typeOverride = cfg.typeOverrides?.[meta.component] || {};
      const slMult = typeOverride.slAtrMult ?? cfg.slAtrMult;
      const tpMult = typeOverride.tpAtrMult ?? cfg.tpAtrMult;

      const rc = strategy.calculateRiskConfig(price, atr, signal, meta.component, {
        marketCond: meta.marketCond,
        strongTrendTPMult: cfg.strongTrendTPMult ?? 1,
        tpMode: cfg.tpMode,
        slMultiplier: slMult,
        tpMultiplier: tpMult,
        minRiskReward: cfg.mrMinRiskReward ?? (
          meta.component === "Scalping" ? cfg.mrMinRiskRewardA : cfg.mrMinRiskRewardB
        ),
        msUseStructureStop: typeOverride.msUseStructureStop ?? cfg.msUseStructureStop,
        msStructureBufferAtr: typeOverride.msStructureBufferAtr ?? cfg.msStructureBufferAtr,
        msMinStopAtr: typeOverride.msMinStopAtr ?? cfg.msMinStopAtr,
        msMaxStopAtr: typeOverride.msMaxStopAtr ?? cfg.msMaxStopAtr,
        structureMeta: meta,
        structureAtr: meta?.atr ?? atr,
        breakoutLevel: meta.breakoutLevel,
        retestExtreme: meta.retestExtreme,
      });
      if (!rc || !(rc.slDistance > 0) || !(rc.tpDistance > 0)) {
        equity.push({ date: isoOf(c), value: round2(capital) });
        continue;
      }
      slDist = rc.slDistance * pairSlMult;
      tpDist = rc.tpDistance * pairSlMult;
      component = resolveWinningComponentKey(meta, strategy, strategyKey);
      marketCond = meta.marketCond;
      plannedRR = rc.riskReward;

      confidence = meta.gradedScore ?? meta.componentConfidence ?? meta.aggregateConfidence ?? null;
      brEnrich = extractBsBrEnrichment(meta);
      mlEnrich = extractStrategyMlEnrichment(meta);
    } else {
      slDist = atr * (cfg.atrMultiplier ?? 1.4) * pairSlMult;
      tpDist = slDist * (cfg.riskReward ?? 2);
      plannedRR = (cfg.riskReward ?? 2);
    }
    if (!(slDist > 0)) { equity.push({ date: isoOf(c), value: round2(capital) }); continue; }

    const makerEntry = cfg.makerEntry === true || cfg.entryMode === "maker";
    const feeEdge = evaluateFeeEdgeGate({
      price,
      tpDistance: tpDist,
      minEdgeFeeMultiple: cfg.minEdgeFeeMultiple,
      perSideFee: makerEntry ? (cfg.makerFeeRate ?? 0.0002) : feeRate,
      perSideSlippage: slip,
    });
    if (!feeEdge.ok) {
      diag.feeEdgeBlock += 1;
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }


    // chasing the breakout close. Latest signal replaces any unfilled pending.
    // Profile runs use the audit entry model (direct entry at signal close).
    if (!profileActive && cfg.retestEntryEnabled) {
      const pullback = (cfg.retestPullbackAtr ?? 0.5) * atr;
      pendingOrder = {
        side: signal,
        limit: signal === "LONG" ? price - pullback : price + pullback,
        slDist,
        tpDist,
        riskPerTrade: adjustedRiskPerTrade,
        expiresIdx: i + (cfg.retestTtlBars ?? 12),
        component,
        tradeType: tradeLeg,
        marketCond,
        plannedRR,
        confidence,
        atr,
        entryRsi: indicators.rsi?.[i] ?? null,
        htfTrend,
        dailyRegime,
        entryMeta: meta || null,
        tfSnapshot,
        strategyLabel: tradeLabel,
        winningComponent: meta?.winningComponent || resolveWinningComponentKey(meta, strategy, strategyKey) || component,
        ...brEnrich,
        ...mlEnrich,
      };
      equity.push({ date: isoOf(c), value: round2(capital) });
      continue;
    }

    // ── 9. Open position (risk-based sizing; leverage irrelevant to PnL) ─────
    const entry = price;
    const size = profileActive
      ? profileTradeMeta.quantity
      : (capital * adjustedRiskPerTrade) / slDist;
    const openSl = profileActive
      ? profileTradeMeta.initialStopLoss
      : (signal === "LONG" ? entry - slDist : entry + slDist);
    const openTp = profileActive
      ? profileTradeMeta.initialTakeProfit
      : (signal === "LONG" ? entry + tpDist : entry - tpDist);
    position = {
      side: signal,
      entry,
      sl: openSl,
      tp: openTp,
      slDist,
      size,
      openIdx: i,
      component,
      tradeType: tradeLeg,
      marketCond,
      plannedRR,
      confidence,
      atr,
      entryRsi: indicators.rsi?.[i] ?? null,
      htfTrend,
      dailyRegime,
      entryMeta: meta || null,
      tfSnapshot,
      strategyLabel: tradeLabel,
      winningComponent: resolveWinningComponentKey(meta, strategy, strategyKey) || component,
      ...(profileActive ? { profile: profileTradeMeta } : {}),
      ...brEnrich,
      ...mlEnrich,
      // SL+ partial-TP state (see checkPartialMilestones) — R is the risk distance,
      // slCurrent is the live stop (moves to BEP/+1R after milestones fire),
      // remainingSize shrinks as partials execute; originalSize stays fixed for
      // milestone % calc (mirrors BotEngine pos.size vs pos.remainingSize).
      R: slDist,
      slCurrent: openSl,
      remainingSize: size,
      originalSize: size,
      m1: false,
      m2: false,
      m3: false,
      ...initPositionExcursions(),
    };
    dailyTradeCount += 1;
    diag.opened += 1;

    equity.push({ date: isoOf(c), value: round2(capital) });
  }

  const profileResult = profileActive ? {
    requested: true,
    active: true,
    profileId: profileContext.profileId,
    profileVersion: profileContext.profileVersion,
    configHash: profileContext.profileConfigHash,
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    symbol: profileContext.canonicalSymbol ?? null,
    regimeD1: profileContext.profile.regimeRequired,
    baseRiskFraction: profileContext.baseRiskFraction,
    transitionMultiplier: profileContext.transitionMultiplier,
    effectiveRiskFraction: profileContext.effectiveRiskFraction,
    minEdgeFeeMultiple: profileContext.minEdgeFeeMultiple,
    exitMode: profileContext.exitMode,
    managementMode: profileContext.managementMode,
    contract: profileContext.contract ?? null,
    evaluated: diag.profileEvaluated,
    ready: diag.profileReady,
    rejections: { ...diag.profileRejections },
  } : null;

  return {
    trades,
    equity,
    stats: buildStats(trades, startCapital, capital),
    // Execution-stage funnel (diag) + the active racer's strategy-gate funnel —
    // parity with the AF multi-position engine so TS/MD/BS strategies are also
    // diagnosable per strategy when a run produces 0/low trades.
    execAblation: diag,
    ablation: (typeof strategy.getAblation === "function")
      ? strategy.getAblation(ablComponentKey)
      : null,
    ablationKey: ablComponentKey,
    ...(profileResult ? { profile: profileResult } : {}),
    meta: {
      strategyKey,
      entryBars: entryCandles.length,
      htfBars: htfCandles?.length ?? 0,
      higherTf,
      feeRate: feeRate || (cfg._feeModel?.takerFeeRate ?? FEE_RATE_PER_SIDE),
      slippage: slip,
      diagnostics: diag,
      exchange: cfg._feeModel?.exchange,
      exchangeLabel: cfg._feeModel?.exchangeLabel,
      feeSchedule: cfg._feeModel ? {
        takerFeeRate: cfg._feeModel.takerFeeRate,
        makerFeeRate: cfg._feeModel.makerFeeRate,
        fundingRate8h: cfg._feeModel.fundingRate8h,
      } : undefined,
      ...(profileResult ? { profile: profileResult } : {}),
    },
  };
}

/**
 * Run a single-signal strategy (TREND_FOLLOWING, MEAN_REVERSION) across a SUBSET of SMART_MONEY_CONCEPTS's own
 * Scalping/Intraday/Swing timeframe definitions — same TF pairs (5m/1h, 15m/1h,
 * 4h/1w), same candle-fetch resilience, but using the single-position engine
 * (strategy.detectSignal contract) instead of AF's detectSignalMulti fusion.
 *
 * WHY: TREND_FOLLOWING's canonical single-TF entry is 5m, and on exchanges with shallow
 * 5m history (e.g. Bitget) that ONE fetch failing killed the whole backtest —
 * unlike AF, whose triple-TF split lets a failing Scalping(5m) leg degrade to
 * 0 trades while Intraday/Swing still run. Routing TREND_FOLLOWING through Intraday(15m)+
 * Swing(4h) — never touching 5m — and MEAN_REVERSION through Scalping(5m)+Intraday(15m)
 * gives them the same per-type resilience, and TREND_FOLLOWING sidesteps the fragile TF
 * entirely. Each type is independent: a failing/empty fetch for one type just
 * skips it (0 trades), the other type's result still renders.
 *
 * @param {Object}   opts        - same shape as runTripleTypeBacktest
 * @param {string[]} typeOrder   - subset of ["Scalping","Intraday","Swing"]
 */
// AF-SCALP-22: TREND_FOLLOWING geometry key TRANSLATION. The FE sends the legacy knob
// names (atrMult / riskReward — FE backtestStrategies TREND_FOLLOWING defaults
// 1.3 / 1.92) and the BE legacy config uses atrMultiplier / riskReward, but the
// engine's SL/TP override chain only reads slAtrMult / tpAtrMult. AF-SCALP-21
// made the chain live inside TrendFollowingStrategy, yet post-deploy CSVs
// (2026-07-07) still show Planned R:R exactly 2.0 on every row — nothing was
// translating the legacy names, so the constructor defaults 1.5/3.0 kept
// winning. Scoped to TF ONLY: riskReward also exists as DEAD config on other
// strategies (e.g. SMC, where it must stay dead) — mapping it globally would
// silently change their SL/TP too.
function normalizeTfGeometryKeys(strategyKey, cfg) {
  if (!isTFKey(strategyKey)) return cfg;
  const out = { ...cfg };
  if (out.slAtrMult == null) out.slAtrMult = out.atrMult ?? out.atrMultiplier;
  if (out.tpAtrMult == null && out.slAtrMult != null) {
    out.tpAtrMult = out.slAtrMult * (out.riskReward ?? 2);
  }
  return out;
}

async function runMultiTypeBacktest(opts = {}, typeOrder) {
  const { strategyKey, capital: startCapital = 1000, enableFees = true, enableSlippage = false } = opts;
  const {
    filterDisabledTradeTypes,
    resolveNaturalRiskTypeOrder,
  } = require("../../../config/tradeTypeAvailability");

  const validation = strategyRegistry.validate(strategyKey);
  if (!validation.valid) throw new Error(`Invalid strategy "${strategyKey}": ${validation.error}`);
  const strategy = validation.strategy;

  const feeModel = resolveFeeModel({ ...opts, enableFees });
  const base = resolveBacktestStrategyDefaults(strategyKey, opts.config);
  const cfg = mergeBacktestCfg(base, opts.config, feeModel);
  const requestedTpMode = getExplicitTpMode(opts.config);
  const feeRate = feeModel.feeRate;
  const slip    = enableSlippage ? (cfg.slippagePct ?? DEFAULT_SLIPPAGE) : 0;

  const allTrades = [];
  const perTypeStats = {};

  // Capital is shared across types (concurrent risk), mirroring runTripleTypeBacktest's
  // documented model: riskPerTrade is the COMBINED cap across all concurrent types.

  // equally — TREND_FOLLOWING combined 0.03 → 1%/2%, MEAN_REVERSION combined 0.015 → 0.5%/1%.

  const filteredTypeOrder = filterDisabledTradeTypes(strategyKey, typeOrder);
  // Keep the full natural denominator even when a leg is intentionally
  // shelved. Filtering here made AMT Intraday/Swing jump from 40% to 50% of
  // the combined cap after Scalping was hidden, changing both sizing and
  // daily-loss behavior without an explicit risk decision.
  const riskTypeOrder = resolveNaturalRiskTypeOrder(
    strategyKey,
    Array.isArray(opts.naturalTypeOrder) && opts.naturalTypeOrder.length
      ? opts.naturalTypeOrder
      : filteredTypeOrder,
  );

  // Opt-in Swing BTC profile: validate before running any leg. Flag off /
  // no profileId => activation inactive and every leg stays on the legacy path.
  const profileActivation = resolveSwingBtcActivationForRun({
    opts,
    config: cfg,
    strategyKey,
    tradeType: filteredTypeOrder.length === 1 ? filteredTypeOrder[0] : null,
    activeTypes: filteredTypeOrder,
    symbol: opts.symbol ?? opts.config?.symbol ?? cfg.symbol ?? null,
    env: opts.profileEnv ?? process.env,
  });
  if (profileActivation.requested && profileActivation.featureEnabled && !profileActivation.active) {
    throw profileRejectionError(profileActivation.reasonCode, profileActivation.profileId || strategyKey);
  }
  let profileSummary = null;

  for (const tradeType of filteredTypeOrder) {

    const timeframe = resolveStrategyTimeframe(strategyKey, tradeType);
    const legOv = cfg.typeOverrides?.[tradeType] ?? {};
    const riskGeometry = resolveRiskGeometry(strategyKey, tradeType, cfg);
    const effectiveTpMode = resolveEffectiveTpMode({
      requestedTpMode,
      legTpMode: legOv.tpMode,
      strategyTpMode: cfg.tpMode,
    });
    const typeConfig = normalizeTfGeometryKeys(strategyKey, {
      ...cfg,

      ...legOv,
      // Explicit FE/API selection wins over the leg's strategy default.
      tpMode: effectiveTpMode,
      higherTf: legOv.higherTf || timeframe?.trend || cfg.higherTf,
      slAtrMult: legOv.slAtrMult ?? cfg.slAtrMult ?? riskGeometry.slAtrMult,
      tpAtrMult: legOv.tpAtrMult ?? cfg.tpAtrMult ?? riskGeometry.tpAtrMult,
      researchRiskGeometry: riskGeometry,
      riskPerTrade: applyLegRiskShare(
        riskShareForType(tradeType, riskTypeOrder, cfg.riskPerTrade ?? 0.01, cfg.typeRiskWeights),
        legOv,
      ),
      // AMT / AUCTION_MARKET_THEORY: Swing → utc_week session; Intraday → utc_day (volumeProfileComponent)
      tradeType,
      activeComponents: [tradeType],
      entryTf: timeframe?.entry || cfg.entryTf,
    });
    const entryCandles = opts.entryCandles?.[tradeType];
    const htfCandles   = opts.htfCandles?.[tradeType];

    if (!entryCandles?.length || entryCandles.length < 60) {
      perTypeStats[tradeType] = { skipped: true, reason: "Insufficient candles" };
      continue;
    }

    const legProfileContext = profileActivation?.active && tradeType === "Swing"
      ? createSwingBtcProfileContext(profileActivation, {
          config: typeConfig,
          legOverrides: legOv,
          managementMode: managementModeFromTpMode(effectiveTpMode),
          contract: opts.contract ?? cfg.contract ?? opts.config?.contract ?? legOv.contract ?? null,
        })
      : null;

    const typeResult = await _runSinglePositionBacktest(
      {
        ...opts,
        strategyKey,
        capital: startCapital,
        config: typeConfig,
        btcEntryCandles: opts.btcEntryCandles?.[tradeType] ?? opts.btcEntryCandles ?? null,
        abortSignal: opts.abortSignal,
        onProgress: opts.onProgress
          ? (pct, bar, total) => opts.onProgress(pct, bar, total, tradeType)
          : undefined,
      },
      strategy,
      typeConfig,
      feeRate,
      slip,
      entryCandles,
      htfCandles || null,
      legProfileContext,
    );

    for (const t of typeResult.trades) {
      allTrades.push({ ...t, component: tradeType, tradeType });
    }
    if (typeResult.meta?.profile) profileSummary = typeResult.meta.profile;
    perTypeStats[tradeType] = {
      trades: typeResult.trades.length,
      wins: typeResult.trades.filter(t => t.result === "win").length,
      entryBars: entryCandles.length,
      htfBars: htfCandles?.length ?? 0,
      // Keep the effective geometry beside the funnel so research output can
      // be audited without reverse-engineering class fallbacks.
      riskGeometry,
      // Execution-stage funnel — how PASSED (strategy-gate) signals turn into
      // opened positions. Surfaces the blind spot between detectSignal and the
      // position open (e.g. the ATR relative gate eating every signal on real data).
      execAblation: typeResult.execAblation ?? null,
      // Per-strategy (active racer) indicator funnel — TS/MD/BS strategies now
      // surface THEIR own gate breakdown, mirroring the AF path.
      ablation: typeResult.ablation ?? null,
      ablationKey: typeResult.ablationKey ?? null,
      ...(typeResult.meta?.profile ? { profile: typeResult.meta.profile } : {}),
    };

    // Inline funnel log for every trade type — parity with runTripleTypeBacktest's
    // AF site, so single-position strategies (TS/MD/BS) are diagnosable per
    // strategy on Scalping / Intraday / Swing.
    if (typeResult.ablationKey
        && (typeResult.ablation || typeResult.execAblation)) {
      try {
        console.log(formatStrategyFunnel(
          typeResult.ablationKey,
          typeResult.ablation,
          typeResult.execAblation,
          `${typeResult.ablationKey} filter funnel (${tradeType}, ${entryCandles.length} bars, ${allTrades.length} trades so far):`,
        ));
      } catch { /* logging must never break a run */ }
    }
  }

  allTrades.sort((a, b) => new Date(a.openTime || a.date) - new Date(b.openTime || b.date));

  let grokResult = null;
  if (opts.grokGate) {
    grokResult = await _applyGrokGate(allTrades, {
      strategyKey,
      symbol: opts.symbol,
      userId: opts.userId,
      grokConfirmFn: opts.grokConfirmFn,
      onGrokProgress: opts.onGrokProgress,
    });
  }
  let workingTrades = grokResult ? grokResult.trades : allTrades;

  let ragResult = null;
  if (opts.ragGate) {
    ragResult = await _applyRagGate(workingTrades, {
      strategyKey,
      symbol: opts.symbol,
      onRagProgress: opts.onRagProgress,
    });
    workingTrades = ragResult.trades;
  }
  const finalTrades = workingTrades;
  const gateApplied = !!(opts.grokGate || opts.ragGate);
  const reconciledPerTypeStats = gateApplied
    ? _refreshPerTypeStatsFromTrades(perTypeStats, finalTrades, startCapital)
    : perTypeStats;

  const { equity, stats } = _computeTripleStats(finalTrades, startCapital);

  return {
    ok: true,
    trades: finalTrades,
    equity,
    perTypeStats: reconciledPerTypeStats,
    stats,
    ...(profileSummary ? { profile: profileSummary } : {}),
    grokGate: !!opts.grokGate,
    grokStats: grokResult?.stats ?? null,
    grokLogs: grokResult?.logs ?? null,
    ragGate: !!opts.ragGate,
    ragStats: ragResult?.stats ?? null,
    ragLogs: ragResult?.logs ?? null,
    meta: {
      strategyKey,
      mode: `multi-tf (${typeOrder.join("+")})`,
      perTypeStats: reconciledPerTypeStats,
      grokGate: !!opts.grokGate,
      grokStats: grokResult?.stats ?? null,
      ragGate: !!opts.ragGate,
      ragStats: ragResult?.stats ?? null,
      exchange: feeModel.exchange,
      exchangeLabel: feeModel.exchangeLabel,
      feeSchedule: {
        takerFeeRate: feeModel.takerFeeRate,
        makerFeeRate: feeModel.makerFeeRate,
        fundingRate8h: feeModel.fundingRate8h,
      },
      ...(profileSummary ? { profile: profileSummary } : {}),
    },
  };
}

module.exports = {
  htfStrengthAtIndex,
  runRealBacktest,
  runTripleTypeBacktest,
  runMultiTypeBacktest,
  mergeTypeOverrides,
  mergeBacktestCfg,
  resolveEffectiveTpMode,
  resolveBacktestStrategyDefaults,
  _isVsaOnlyJob,
  _isWyckoffOnlyJob,
  formatScalpingFunnel,
  formatStrategyFunnel,
  formatExecSection,
  resolveAblationStrategyKey,
  getAblationSchemaFor,
  smcAblationApplies,
  resolveFeeModel,
  estimateFundingCost,
  _computeTripleStats,
  _refreshPerTypeStatsFromTrades,
  _applyGrokGate,
  _applyRagGate,
  _resolveRagStrategyFilterKeys,
  _ragScoreFromOutcomes,
  RAG_MIN_SUPPORT,
  resolveTsCombination,
  resolveTsLayerFlags,
  resolveMdCombination,
  resolveBsCombination,
  resolveTradeDisplayName,
  extractBsBrEnrichment,
  extractTsVpEnrichment,
  extractTsTfEnrichment,
  extractTsMsEnrichment,
  extractMdMrEnrichment,
  extractMdSdEnrichment,
  extractMdSaEnrichment,
  extractBsIctEnrichment,
  extractBsLsEnrichment,
  extractAfVsaEnrichment,
  extractAfWyckoffEnrichment,
  extractStrategyMlEnrichment,
};
