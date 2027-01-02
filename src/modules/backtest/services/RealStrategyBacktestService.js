/**
 * Component backtests for Mean Drift. BTC portfolio profiles run through
 * their dedicated simulators in runBacktestJob.
 */
const { calcIndicators, detectHTFTrend, calcEMA, calcATR, calcRSI, calcSMA, calcADX } = require("../../../core/analytics-engine/indicators");

/**
 * O(1) HTF trend at closed HTF index j — parity with detectHTFTrend(htfCandles.slice(0, j + 1)).
 * The slice+recalc path was O(j) per unique HTF index (~4k× on a 180d Scalping run) and
 * dominated bar-loop time on large 5m datasets.
 */
function htfTrendAtIndex(j, htfCandles, htfEmaFastArr, htfEmaSlowArr, cfg = {}) {
  if (j < 0) return "UNKNOWN";
  const htfEmaSlowPeriod = cfg.htfEmaSlow ?? 21;
  if (!htfCandles?.length || j < htfEmaSlowPeriod + 5) return "SIDEWAYS";
  const idx = j - 1; // detectHTFTrend(window len j+1) reads ema at index length-2
  if (idx < 0) return "SIDEWAYS";
  const ef = htfEmaFastArr?.[idx];
  const es = htfEmaSlowArr?.[idx];
  const price = htfCandles[idx]?.close;
  if (ef == null || es == null || price == null) return "SIDEWAYS";
  const spreadPct = Math.abs(ef - es) / price * 100;
  const sidewaysThresholdPct = cfg.sidewaysThresholdPct ?? 0.2;
  if (spreadPct < sidewaysThresholdPct) return "SIDEWAYS";
  if (ef > es && price > ef) return "BULLISH";
  if (ef < es && price < ef) return "BEARISH";
  return "SIDEWAYS";
}

/** Strength at the same completed candle used by htfTrendAtIndex. */
function htfStrengthAtIndex(formingIndex, emaFast, emaSlow, atr) {
  const j = formingIndex - 1;
  if (j < 0) return null;
  const fast = emaFast?.[j], slow = emaSlow?.[j], range = atr?.[j];
  if (fast == null || slow == null || range == null || range <= 0) return null;
  return Math.min(Math.abs(fast - slow) / range, 1.0);
}
const { strategyRegistry } = require("../../../core/strategy-engine/index");
const { STRATEGIES, resolveStrategyDefaults } = require("#config/strategyDefaults.js");
const { meanReversionRegimeFilter } = require("../../../core/signal-engine/htfRegimeFilter");
const { computeStatisticalArbitrageZ } = require("../../../core/strategy-engine/md/statisticalArbitrageEntry");
const { riskShareForType, applyLegRiskShare } = require("../../../core/risk-engine/typeRiskLadder");
const {
  buildAtrBaseline,
  checkNoTradeSessionGate,
  evaluateFeeEdgeGate,
} = require("../../../core/risk-engine/entryRiskGates");
const { computeDailyTrendStrength, getRegimeForDate, applyRegimeGate } = require("../../../core/signal-engine/dailyRegimeGate");
const {
  resolveSmcSessionGateFlags,
  holdHoursBetween,
} = require("../../../core/strategy-engine/af/smcEntry");
const {
  initPositionExcursions,
  updatePositionExcursions,
  computeExcursionFields,
} = require("../../../shared/backtest/tradeExcursion");
const { buildBacktestEntryContext } = require("../../analytics/domain/engineTradeMlAdapter");
const { resolveEntryReasons } = require("../../../server/services/csv/strategyReasonFormatters");
const { resolveFeeSchedule } = require("../../../shared/constants/exchangeFeeSchedules");
const { normalizeStrategyKey, isPortfolioStrategy, isRetiredStrategy } = require("../../../config/strategyKeyNormalizer");
const {
  inversePnlBtc,
  inverseFeeBtc,
  inverseRoundTripFeeBtc,
  inverseRiskQuantityUsd,
  inverseMarginBtc,
} = require("../../../core/execution-engine/coinMargin");

function assertComponentBacktest({ strategyKey, config }) {
  const keys = [strategyKey, ...(config?.selectedComponents || [])];
  if (keys.some(isRetiredStrategy)) throw new Error("Strategi sudah dihapus.");
  if (keys.some(isPortfolioStrategy)) throw new Error("Gunakan backtest portofolio BTCUSDT.");
}
const { resolveRagStrategyFilterKeys: resolveRagFilterKeysForKey } = require("../../../config/strategies");
const {
  requiresHtfDirectionalBlock,
  requiresHtfFailClosed,
} = require("../../../config/htfMode");

const TRADE_LEG_NAMES = new Set(["Scalping", "Intraday", "Swing", "A", "B", "C"]);
const LEG_ABC = Object.freeze({ A: "Scalping", B: "Intraday", C: "Swing" });

/** Resolve Scalping/Intraday/Swing for typeOverrides (TIME_STOP, fees). position.component is the winning racer key, not the leg. */
function resolvePositionTradeLeg(position, cfg = {}) {
  return position?.tradeType
    || position?.entryMeta?.tradeType
    || (TRADE_LEG_NAMES.has(position?.entryMeta?.component) ? position.entryMeta.component : null)
    || cfg.tradeType
    || LEG_ABC[position?.component]
    || (TRADE_LEG_NAMES.has(position?.component) ? position.component : null);
}

/** Coerce indicator snapshots to a finite scalar (reject arrays / absurd values). */
function scalarIndicator(v, { min = -Infinity, max = Infinity } = {}) {
  if (v == null || v === "") return null;
  if (Array.isArray(v)) {
    for (let i = v.length - 1; i >= 0; i--) {
      const n = Number(v[i]);
      if (Number.isFinite(n) && n >= min && n <= max) return n;
    }
    return null;
  }
  if (typeof v === "object") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

// Strategy-key checks normalize ingress aliases via ACL — FE may send Gen2 component keys.
const MR_COMPONENTS = new Set(["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"]);

const isMRKey = (k) => {
  const n = normalizeStrategyKey(String(k || "").toUpperCase());
  return MR_COMPONENTS.has(n)
    || ["SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"].includes(String(k || "").toUpperCase());
};
const isSaKey = (k) => String(k || "").toUpperCase() === "STATISTICAL_ARBITRAGE";

/** Align benchmark (BTC) closes to entry-TF bar timestamps for SA residual z-score. */
function alignBenchmarkCloses(entryCandles, benchmarkCandles) {
  if (!Array.isArray(entryCandles) || !Array.isArray(benchmarkCandles) || !benchmarkCandles.length) {
    return null;
  }
  const byTs = new Map();
  for (const c of benchmarkCandles) byTs.set(c.timestamp, c.close);
  return entryCandles.map((c) => {
    const v = byTs.get(c.timestamp);
    return v == null ? null : v;
  });
}

/**
 * Deep-merge per-leg typeOverrides so a partial/empty client payload cannot
 * wipe SSOT knobs (atrGateRelative, atrMinMult, conf floors, …).
 *
 * Shallow `{ ...base, ...opts }` replaces the whole typeOverrides object —
 * dataset-expand used to send `{ Scalping: {} }` and FE Advance sends
 * `typeOverrides: {}`, both of which deleted Scalping.atrGateRelative and
 * fell back to absolute atrMinMult=0.8 → 100% ATR gate rejects on real 5m.
 */
function mergeTypeOverrides(baseOv, overrideOv) {
  const base = (baseOv && typeof baseOv === "object" && !Array.isArray(baseOv)) ? baseOv : {};
  if (!overrideOv || typeof overrideOv !== "object" || Array.isArray(overrideOv)) {
    return { ...base };
  }
  const legs = new Set([...Object.keys(base), ...Object.keys(overrideOv)]);
  const out = {};
  for (const leg of legs) {
    const b = base[leg];
    const o = overrideOv[leg];
    if (o && typeof o === "object" && !Array.isArray(o)) {
      out[leg] = { ...(b && typeof b === "object" ? b : {}), ...o };
    } else if (o !== undefined) {
      out[leg] = o;
    } else if (b && typeof b === "object" && !Array.isArray(b)) {
      out[leg] = { ...b };
    } else {
      out[leg] = b;
    }
  }
  return out;
}

function mergeBacktestCfg(base, optsConfig, feeModel) {
  const opts = optsConfig || {};
  const { typeOverrides: optsTypeOverrides, ...optsRest } = opts;
  return {
    ...base,
    ...optsRest,
    typeOverrides: mergeTypeOverrides(base?.typeOverrides, optsTypeOverrides),
    makerFeeRate: opts.makerFeeRate ?? feeModel.makerFeeRate,
    fundingRate8h: feeModel.fundingRate8h,
    _feeModel: feeModel,
  };
}

/**
 * Resolve the effective exit mode for one backtest leg.
 *
 * `tpMode` from the FE is a run-level/user choice, while the strategy's
 * `typeOverrides[leg].tpMode` is only a strategy default.  The explicit run
 * choice must win; otherwise spreading the leg override after the base config
 * silently turns Fixed TP back into the partial ladder.
 *
 * Internally the execution engines use `full` for a 100% TP exit.  The API/FE
 * also use `fixed`, so normalize both names here and keep `partial` intact.
 */
function resolveEffectiveTpMode({ requestedTpMode, legTpMode, strategyTpMode, fallback = "full" } = {}) {
  const normalize = (value) => {
    const mode = String(value ?? "").trim().toLowerCase();
    if (mode === "fixed" || mode === "full") return "full";
    if (mode === "partial") return "partial";
    return null;
  };

  return normalize(requestedTpMode)
    ?? normalize(legTpMode)
    ?? normalize(strategyTpMode)
    ?? normalize(fallback)
    ?? "full";
}

function getExplicitTpMode(config) {
  return config && Object.prototype.hasOwnProperty.call(config, "tpMode")
    ? config.tpMode
    : undefined;
}

function resolveBacktestStrategyDefaults(strategyKey) {
  assertComponentBacktest({ strategyKey });
  return resolveStrategyDefaults(strategyKey);
}


/**
 * Resolve MD race participants from Advance selectedComponents.
 */
function resolveMdCombination(cfg = {}) {
  const mode = String(cfg.mdCombinationMode || "race").toLowerCase();
  const comps = cfg.selectedComponents || cfg.activeStrategyComponents || null;
  const mdComps = Array.isArray(comps)
    ? comps.filter((c) => isMRKey(c))
    : [];
  const upper = mdComps.map((c) => String(c).toUpperCase());
  const selectedComponents = upper.length
    ? upper.map((c) => {
      if (c === "SUPPLY_AND_DEMAND") return "SUPPLY_AND_DEMAND";
      if (c === "STATISTICAL_ARBITRAGE") return "STATISTICAL_ARBITRAGE";
      return normalizeStrategyKey(c);
    }).filter((c) => MR_COMPONENTS.has(c))
    : null;
  return {
    mdCombinationMode: mode === "layering" || mode === "pipeline" ? "pipeline" : mode,
    selectedComponents,
    mdActiveRacers: selectedComponents || cfg.mdActiveRacers || null,
  };
}

const {
  extractMdMrEnrichment,
  extractMdSdEnrichment,
  extractMdSaEnrichment,
  extractAfVsaEnrichment,
  extractAfWyckoffEnrichment,
  extractSmcEnrichment,
  extractBrEnrichment,
  extractGradedScoreEnrichment,
  ALL_ML_ENRICH_KEYS,
} = require("../../../shared/csv/strategyMlEnrichment");
const { enrichMetaWithGradedScore } = require("../../../core/strategy-engine/scoring/ComponentScoringEngine");

/**
 * Resolve the winning racer/component key for trade attribution.
 * Never treat trade-leg names (Scalping/Intraday/Swing) as strategy components.
 * Prefer a recorded winner to the component that last evaluated the bar.
 */
function resolveWinningComponentKey(meta, strategy, strategyKey) {
  if (meta?.winningComponent) return meta.winningComponent;
  const raceMeta = typeof strategy?.getLastRaceMeta === "function"
    ? strategy.getLastRaceMeta()
    : null;
  if (raceMeta?.winningComponent) return raceMeta.winningComponent;
  const comp = meta?.component;
  if (comp && !TRADE_LEG_NAMES.has(comp)) {
    const n = normalizeStrategyKey(String(comp).toUpperCase());
    if (n && !isRetiredStrategy(n)) return n;
  }
  return strategyKey;
}

/** Sprint 16: enrich signal meta with graded 0-100 score (live/backtest parity). */
function resolveEnrichedSignalMeta(strategy, strategyKey, rawMeta = null, tradeType = null) {
  const signalMeta = typeof strategy?.getLastSignalMeta === "function"
    ? strategy.getLastSignalMeta()
    : null;
  const meta = rawMeta
    ? {
        ...(signalMeta || {}),
        ...rawMeta,
        winningComponent: resolveWinningComponentKey(
          { ...(signalMeta || {}), ...rawMeta },
          strategy,
          strategyKey,
        ),
      }
    : signalMeta;
  if (!meta) return null;
  const key = resolveWinningComponentKey(meta, strategy, strategyKey);
  const leg = tradeType ?? meta.tradeType ?? (
    TRADE_LEG_NAMES.has(meta.component) ? meta.component : null
  );

  // Preserve a graded score recorded by the strategy before merging signal metadata.
  const canonicalByLeg = meta.gradedConfidence || meta.gradedScores;
  const canonicalScore = leg && canonicalByLeg
    ? Number(canonicalByLeg[leg] ?? canonicalByLeg[leg === "Scalping" ? "A" : leg === "Intraday" ? "B" : "C"])
    : NaN;
  if (Number.isFinite(canonicalScore)) {
    return {
      ...meta,
      winningComponent: key,
      tradeType: leg,
      component: leg ?? (TRADE_LEG_NAMES.has(meta.component) ? meta.component : key),
      gradedScore: canonicalScore,
      componentConfidence: canonicalScore,
      scoringStrategyKey: key,
    };
  }
  return enrichMetaWithGradedScore({
    ...meta,
    winningComponent: key,
    tradeType: leg,
    component: leg ?? (TRADE_LEG_NAMES.has(meta.component) ? meta.component : key),
  }, key);
}

/** Sprint 15 + Sprint 16: collect all strategy ML enrichments from signal meta. */
function extractStrategyMlEnrichment(meta) {
  if (!meta) return {};
  return {
    ...extractSmcEnrichment(meta),
    ...extractBrEnrichment(meta),
    ...extractGradedScoreEnrichment(meta),
    ...extractMdMrEnrichment(meta),
    ...extractMdSdEnrichment(meta),
    ...extractMdSaEnrichment(meta),
    ...extractAfVsaEnrichment(meta),
    ...extractAfWyckoffEnrichment(meta),
  };
}

/** Defaults = Bitget retail schedule (historical hardcode; prefer resolveFeeModel). */
const _DEFAULT_FEE = resolveFeeSchedule("bitget");
const FEE_RATE_PER_SIDE = _DEFAULT_FEE.takerFeeRate; // Bitget USDT-M taker ~0.06%/side
const DEFAULT_SLIPPAGE = 0.0005;
/** Typical crypto perpetual funding ~0.01% per 8h (conservative cost model). */
const FUNDING_RATE_8H = _DEFAULT_FEE.fundingRate8h;
const MS_PER_8H = 8 * 60 * 60 * 1000;

/**
 * Resolve taker/maker/funding from opts.feeSchedule, opts.exchangeType, or Bitget default.
 * @param {{ exchangeType?: string, feeSchedule?: object, enableFees?: boolean }} opts
 */
function resolveFeeModel(opts = {}) {
  const schedule = opts.feeSchedule?.takerFeeRate != null
    ? opts.feeSchedule
    : resolveFeeSchedule(opts.exchangeType);
  const enableFees = opts.enableFees !== false;
  return {
    schedule,
    exchange: schedule.exchange,
    exchangeLabel: schedule.label,
    takerFeeRate: schedule.takerFeeRate,
    makerFeeRate: schedule.makerFeeRate,
    fundingRate8h: schedule.fundingRate8h,
    feeRate: enableFees ? schedule.takerFeeRate : 0,
  };
}

/** Accrue absolute funding cost over hold time (parity with live funding drag). */
function estimateFundingCost(entryPrice, size, openTs, closeTs, enabled, fundingRate8h = FUNDING_RATE_8H) {
  if (!enabled || !(entryPrice > 0) || !(size > 0)) return 0;
  const holdMs = Math.max(0, (closeTs || 0) - (openTs || 0));
  const periods = holdMs / MS_PER_8H;
  const rate = Number.isFinite(fundingRate8h) ? fundingRate8h : FUNDING_RATE_8H;
  return periods * rate * entryPrice * size;
}

function estimateCoinFundingCost(entryPrice, quantityUsd, openTs, closeTs, enabled, fundingRate8h = FUNDING_RATE_8H) {
  if (!enabled || !(entryPrice > 0) || !(quantityUsd > 0)) return 0;
  const holdMs = Math.max(0, (closeTs || 0) - (openTs || 0));
  const periods = holdMs / MS_PER_8H;
  const rate = Number.isFinite(fundingRate8h) ? fundingRate8h : FUNDING_RATE_8H;
  return periods * rate * quantityUsd / entryPrice;
}

/** Map an entry-bar open time to the HTF candle forming at that time.
 * Consumers must subtract one to use a completed HTF candle. HTF direction
 * already does so inside htfTrendAtIndex; strength must use the same index.
 */
function buildHtfIndexPointer(entryCandles, htfCandles) {
  const out = new Array(entryCandles.length).fill(-1);
  let j = 0;
  for (let i = 0; i < entryCandles.length; i++) {
    const t = entryCandles[i].timestamp;
    while (j < htfCandles.length && htfCandles[j].timestamp <= t) j++;
    out[i] = j - 1; // last htf candle whose open-time <= entry bar time
  }
  return out;
}

function isoOf(c) {
  if (c.date) return c.date;
  const ts = c.timestamp ?? c.openTime ?? c.time;
  return ts != null ? new Date(ts).toISOString() : null;
}

/** Attach full entryContext for RAG gate / WinPredictor (mirrors live ML pipeline). */
function withBacktestEntryContext(tradeObj, position, strategyKey, displayName) {
  const label = displayName || strategyKey;
  const entryMeta = tradeObj.entryMeta ?? position?.entryMeta ?? null;
  if (tradeObj.entryMeta == null && entryMeta != null) tradeObj.entryMeta = entryMeta;

  const entry = tradeObj.entry ?? position?.entry;
  // Guard against array/object bleed into CSV numeric columns (ATR/RSI showing 1e15+).
  const atr = scalarIndicator(position?.atr ?? tradeObj.atr, { min: 0, max: 1e9 });
  const entryRsi = scalarIndicator(position?.entryRsi ?? tradeObj.entryRsi, { min: 0, max: 100 });
  const entryPx = scalarIndicator(entry, { min: 0, max: 1e12 });
  const slPx = scalarIndicator(tradeObj.sl ?? position?.sl, { min: 0, max: 1e12 });
  const tpPx = scalarIndicator(tradeObj.tp ?? position?.tp, { min: 0, max: 1e12 });
  if (atr != null) tradeObj.atr = atr;
  else if (tradeObj.atr != null) tradeObj.atr = null;
  if (entryRsi != null) tradeObj.entryRsi = entryRsi;
  else if (tradeObj.entryRsi != null) tradeObj.entryRsi = null;
  if (entryPx != null) tradeObj.entry = entryPx;
  if (slPx != null) tradeObj.sl = slPx;
  else if (tradeObj.sl != null) tradeObj.sl = null;
  if (tpPx != null) tradeObj.tp = tpPx;
  else if (tradeObj.tp != null) tradeObj.tp = null;

  const winner =
    position?.winningComponent
    ?? tradeObj.winningComponent
    ?? resolveWinningComponentKey(entryMeta, null, strategyKey);
  if (winner) {
    tradeObj.winningComponent = winner;
    tradeObj.strategyKey = winner;
  } else {
    tradeObj.strategyKey = strategyKey;
  }

  const ctxSource = {
    entry: entryPx ?? entry,
    atr:        atr ?? 0,
    entryRsi:   entryRsi ?? 50,
    htfTrend:   position?.htfTrend ?? tradeObj.htfTrend ?? null,
    marketCond: position?.marketCond ?? tradeObj.marketCond ?? null,
    confidence: position?.confidence ?? tradeObj.confidence ?? null,
    tradeType:  tradeObj.tradeType ?? tradeObj.component ?? position?.component,
    strategy:   label,
  };
  tradeObj.strategy = label;
  tradeObj.strategyLabel = label;

  // Sprint 14/15: pass through strategy ML enrichment columns for CSV / WinPredictor
  const ENRICH_KEYS = [
    "bbSqueezeWidthAtr", "breakoutVolumeRatio", "retestDepthAtr",
    "rejectionWickPct", "consolidationBars", "breakoutCandleAtr",
    "bbWidth", "volumeRatio",
    ...ALL_ML_ENRICH_KEYS,
  ];
  for (const k of ENRICH_KEYS) {
    if (tradeObj[k] == null && position?.[k] != null) tradeObj[k] = position[k];
  }

  // Compute human-readable entryReasons at close so FE client CSV + archive
  // export both see a string (FE previously only passthrough'd entryReasons).
  const reasonKey =
    tradeObj.winningComponent
    || position?.winningComponent
    || resolveWinningComponentKey(entryMeta, null, strategyKey);
  if (tradeObj.entryReasons == null || tradeObj.entryReasons === "") {
    const resolved = resolveEntryReasons(reasonKey, entryMeta);
    tradeObj.entryReasons = resolved || null;
  }

  tradeObj.entryContext = buildBacktestEntryContext(ctxSource, {
    strategyKey,
    openTime: tradeObj.openTime,
    price:    ctxSource.entry,
  });
  return tradeObj;
}

function resolveStrategyDisplayName(strategyKey, cfg = {}) {
  if (cfg.strategyDisplayName) return cfg.strategyDisplayName;
  if (cfg.displayLabel) return cfg.displayLabel;
  const comps = cfg.selectedComponents || cfg.activeStrategyComponents;
  if (Array.isArray(comps) && comps.length) {
    // Race mode: run header lists the unlocked pool; per-trade labels come from
    // the winning racer via getLastSignalMeta().strategyLabel.
    const labels = comps.map((c) => {
      const s = STRATEGIES[c];
      return s?.label || c;
    });
    if (labels.length === 1) return labels[0];
    if (labels.length > 1) {
      const mdMode = String(cfg.mdCombinationMode || "race").toLowerCase();
      const isMd = comps.some((c) => isMRKey(c));
      if (isMd && mdMode === "race") return `Mean Drift race (${labels.join(", ")})`;
      return labels.join(" + ");
    }
  }
  return STRATEGIES[strategyKey]?.label || strategyKey;
}

function resolveTradeDisplayName(strategyKey, cfg, meta, fallbackDisplayName) {
  if (meta?.strategyLabel) return meta.strategyLabel;
  if (meta?.winningComponent && STRATEGIES[meta.winningComponent]?.label) {
    return STRATEGIES[meta.winningComponent].label;
  }
  return fallbackDisplayName || resolveStrategyDisplayName(strategyKey, cfg);
}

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
function _computeTripleStats(trades, startCapital, precision = 2) {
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
      finalCapital: capital.toFixed(precision),
      profitFactor: grossLoss > 0 ? (grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? "Inf" : "0.00"),
      avgWin:  (wins.length ? grossWin / wins.length : 0).toFixed(precision),
      avgLoss: (losses.length ? grossLoss / losses.length : 0).toFixed(precision),
      riskReward: (losses.length && wins.length)
        ? ((grossWin / wins.length) / (grossLoss / losses.length)).toFixed(2)
        : "0.00",
      maxDrawdown: (mdd * 100).toFixed(2),
      sharpe: std > 0 ? ((avg / std) * Math.sqrt(252)).toFixed(2) : "0.00",
      totalFees: trades.reduce((s, t) => s + (t.fee || 0), 0).toFixed(precision),
    },
  };
}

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
  const grokKey = ctx.strategyKey;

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
  try {
    embeddingCount = await vs.count().catch(() => 0);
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

/** Format execution counters for both current and archived reports. */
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

/** Attribute a Mean Drift run to the selected component. */
function resolveAblationStrategyKey(strategyKey, config = {}) {
  const strat = strategyRegistry.get(strategyKey);
  if (!strat || typeof strat.getComponentKeys !== "function") {
    return normalizeStrategyKey(strategyKey) || strategyKey || null;
  }
  const compKeys = strat.getComponentKeys();
  const upper = String(strategyKey || "").toUpperCase();
  // Direct NON-primary component selection wins (e.g. SUPPLY_AND_DEMAND).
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

function formatStrategyFunnel(componentKey, abl, execAbl, headerLine) {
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

async function runRealBacktest(opts = {}) {
  assertComponentBacktest(opts);
  const {
    entryCandles = [],
    htfCandles = null,
    strategyKey = "MEAN_REVERSION",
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

  return await _runSinglePositionBacktest(opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles);
}

/**
 * Single-position engine (strategy.detectSignal contract — SL/TP only, no fusion
 * voting). Used by runRealBacktest's non-AF single-TF path, and by
 * runMultiTypeBacktest below (MEAN_REVERSION running as a subset of AF's own
 * Scalping/Intraday/Swing "types" — one call per type — so a failing type
 * degrades to 0 trades instead of killing the whole backtest, mirroring AF's
 * triple-TF resilience without AF's detectSignalMulti fusion logic).
 */
async function _runSinglePositionBacktest(opts, strategy, cfg, feeRate, slip, entryCandles, htfCandles) {
  const strategyKey = opts.strategyKey || "MEAN_REVERSION";
  const marginModel = opts.marginModel || cfg.marginModel || "coin_m";
  const isCoinM = marginModel === "coin_m";
  const capitalInput = Number(opts.capital || 1000);
  const referencePrice = Number(entryCandles?.[0]?.close || entryCandles?.[0]?.open || 100_000);
  // API capital remains a USD allocation for backwards-compatible forms. The
  // replay ledger itself is BTC for Coin-M, matching live/dry-run settlement.
  const startCapital = isCoinM && referencePrice > 0
    ? capitalInput / referencePrice
    : capitalInput;
  const mdCombo = resolveMdCombination(cfg);
  const mdSelectedComponents = mdCombo.selectedComponents || cfg.selectedComponents;
  const strategyDisplayName = resolveStrategyDisplayName(strategyKey, {
    ...cfg,
    selectedComponents: mdSelectedComponents,
    mdCombinationMode: mdCombo.mdCombinationMode,
  });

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

  if (isMeanReversion && htfCandles?.length >= 30) {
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
  }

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

  // SL+ Trailing Partial Take Profit (mirrors BotEngine._checkSLPlusMilestones).
  const tpModeCfg = cfg.tpMode ?? "full";
  const slPlusEnabled = tpModeCfg === "partial" && (cfg.slPlusEnabled ?? true);
  const slPlusPartial1Pct = cfg.slPlusPartial1Pct ?? 0.40;
  const slPlusPartial2Pct = cfg.slPlusPartial2Pct ?? 0.275;
  // Ladder trigger R-multiples, per-leg tunable via typeOverrides (cfg here is
  // the per-type merged config). Mirrors the multi-position engine — the knob
  // was added there first and this single-position engine (the one MEAN_REVERSION
  // actually run through) kept the hardcoded 1.0/2.0, silently ignoring it.
  const slPlusM1R = cfg.slPlusM1R ?? 1.0;
  const slPlusM2R = cfg.slPlusM2R ?? 2.0;
  const slPlusBeOffsetR = Number.isFinite(cfg.slPlusBeOffsetR) ? cfg.slPlusBeOffsetR : 0.3;

  const pnlFor = (side, entryPrice, exitPrice, size) => isCoinM
    ? inversePnlBtc(side, entryPrice, exitPrice, size)
    : (side === "LONG" ? (exitPrice - entryPrice) * size : (entryPrice - exitPrice) * size);
  const feeFor = (entryPrice, exitPrice, size, useMaker = false) => isCoinM
    ? inverseFeeBtc(entryPrice, size, useMaker ? (cfg.makerFeeRate ?? 0.0002) : feeRate)
      + inverseFeeBtc(exitPrice, size, useMaker ? (cfg.makerFeeRate ?? 0.0002) : feeRate)
    : ((useMaker ? (cfg.makerFeeRate ?? 0.0002) : feeRate) * entryPrice * size
      + (useMaker ? (cfg.makerFeeRate ?? 0.0002) : feeRate) * exitPrice * size);
  const fundingFor = (entryPrice, size, openTs, closeTs) => isCoinM
    ? estimateCoinFundingCost(entryPrice, size, openTs, closeTs,
      cfg.simulateFunding !== false && feeRate > 0, cfg.fundingRate8h ?? FUNDING_RATE_8H)
    : estimateFundingCost(entryPrice, size, openTs, closeTs,
      cfg.simulateFunding !== false && feeRate > 0, cfg.fundingRate8h ?? FUNDING_RATE_8H);
  const pnlPctFor = (pnl, pos, size) => {
    const margin = isCoinM
      ? (pos.marginReserved ?? inverseMarginBtc(pos.entry, size, cfg.leverage ?? 1))
      : pos.entry * size;
    return margin > 0 ? pnl / margin * 100 : 0;
  };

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
      if (slip && !useMaker) px = position.side === "LONG" ? px * (1 - slip) : px * (1 + slip);
      const grossPnl = pnlFor(position.side, position.entry, px, size);
      const fee = feeFor(position.entry, px, size, useMaker);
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
        pnlPct: pnlPctFor(pnl, position, size),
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
    const grossPnl = pnlFor(position.side, position.entry, px, closeSize);
    const entryFeeRate = useMaker ? makerRate : feeRate;
    const exitFeeRate  = (useMaker && isLimitExit) ? makerRate : feeRate;
    const fee = isCoinM
      ? inverseFeeBtc(position.entry, closeSize, entryFeeRate)
        + inverseFeeBtc(px, closeSize, exitFeeRate)
      : entryFeeRate * position.entry * closeSize + exitFeeRate * px * closeSize;
    const openTs = entryCandles[position.openIdx]?.timestamp ?? 0;
    const closeTs = entryCandles[exitIdx]?.timestamp ?? 0;
    const funding = fundingFor(position.entry, closeSize, openTs, closeTs);
    const pnl = grossPnl - fee - funding;
    capital += pnl;

    let feeOut = fee;
    if (feeRate > 0 && closeSize > 0 && feeOut === 0) {
      feeOut = isCoinM
        ? inverseRoundTripFeeBtc(position.entry, px, closeSize, feeRate)
        : feeRate * (position.entry + px) * closeSize;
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
      pnlPct: closeSize > 0 ? pnlPctFor(pnl, position, closeSize) : 0,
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

      vwapAtrMult: cfg.vwapAtrMult,
      selectedComponents: mdSelectedComponents || cfg.selectedComponents,
      mdCombinationMode: mdCombo.mdCombinationMode,
      mdActiveRacers: mdCombo.mdActiveRacers || cfg.mdActiveRacers,
      afEnabledComponents: cfg.afEnabledComponents || cfg.selectedComponents,
      timestamps: indicators.timestamps,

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
      const u = pnlFor(position.side, position.entry, price, sz);
      if (u < 0) floatingLoss = Math.abs(u);
    }
    if (dailyBase > 0 && (dailyLoss + floatingLoss) / dailyBase >= maxDailyLossPct) { diag.dailyLossBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
    const atrPct = (atr / price) * 100;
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

    // ── 7. validateEntry (mirror step 9) ────────────────────────────────────
    const meta = entryMeta;
    if (typeof strategy.validateEntry === "function") {
      try {
        const legName = meta?.component || meta?.winningComponent;
        const legOverride = legName ? (cfg.typeOverrides?.[legName] || {}) : {};
        const baselineNow = atrBaseline?.[i] ?? null;
        const v = strategy.validateEntry(price, atr, c.volume, indicators.volSMA?.[i] || 0, {
          ...cfg,
          ...legOverride,
          _atrBaseline: baselineNow,
          atrBaseline: baselineNow,
        });
        if (v && v.valid === false) { diag.validateBlock += 1; equity.push({ date: isoOf(c), value: round2(capital) }); continue; }
      } catch { /* degrade open — same as live */ }
    }

    // ── 8. Component-aware SL/TP (mirror step 11d) ──────────────────────────
    const tradeLabel = resolveTradeDisplayName(strategyKey, cfg, meta, strategyDisplayName);
    const tradeLeg = meta?.tradeType
      || (TRADE_LEG_NAMES.has(meta?.component) ? meta.component : null)
      || cfg.tradeType
      || null;
    let slDist, tpDist, component = "B", marketCond = null, plannedRR, confidence = null;
    const pairSlMult = cfg.pairSlMultiplier || 1; // STABLE/VOLATILE tier adjustment
    let mlEnrich = {};
    if (meta && typeof strategy.calculateRiskConfig === "function") {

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

    // ── 9. Open position (risk-based sizing in settlement currency) ──────────
    const entry = price;
    const openSl = signal === "LONG" ? entry - slDist : entry + slDist;
    const riskBudget = capital * adjustedRiskPerTrade;
    const size = isCoinM
      ? inverseRiskQuantityUsd(riskBudget, entry, openSl)
      : (riskBudget / slDist);
    position = {
      side: signal,
      entry,
      sl: openSl,
      tp: signal === "LONG" ? entry + tpDist : entry - tpDist,
      slDist,
      size,
      sizeUnit: isCoinM ? "USD" : "base",
      marginUnit: isCoinM ? "BTC" : "USDT",
      marginModel,
      marginReserved: isCoinM ? inverseMarginBtc(entry, size, cfg.leverage ?? 1) : (entry * size) / (cfg.leverage ?? 1),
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
      strategyLabel: tradeLabel,
      winningComponent: resolveWinningComponentKey(meta, strategy, strategyKey) || component,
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
      marginModel,
      marginUnit: isCoinM ? "BTC" : "USDT",
      pnlCurrency: isCoinM ? "BTC" : "USDT",
      quantityUnit: isCoinM ? "USD" : "base",
      capitalInput,
      capitalInputCurrency: isCoinM ? "USD" : (cfg._feeModel?.quoteCoin || "USDT"),
      referencePrice,
      feeSchedule: cfg._feeModel ? {
        takerFeeRate: cfg._feeModel.takerFeeRate,
        makerFeeRate: cfg._feeModel.makerFeeRate,
        fundingRate8h: cfg._feeModel.fundingRate8h,
      } : undefined,
    },
  };
}

async function runMultiTypeBacktest(opts = {}, typeOrder) {
  assertComponentBacktest(opts);
  const { strategyKey, capital: startCapital = 1000, enableFees = true, enableSlippage = false } = opts;
  const {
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

  // All trade types share the risk cap for this strategy.
  const riskTypeOrder = resolveNaturalRiskTypeOrder(
    strategyKey,
    Array.isArray(opts.naturalTypeOrder) && opts.naturalTypeOrder.length
      ? opts.naturalTypeOrder
      : typeOrder,
  );
  // Mirror backtest.js TYPE_TF (Sprint 14 ladder: Scalping 5m/1h · Intraday
  // 15m/4h · Swing 4h/1w) so ADX weekly soft-cap + HTF directional gates know
  // which trend TF each leg uses.
  const TYPE_TF_HTF = {
    Scalping: "1h",
    Intraday: "1h",
    Swing: "1w",
  };
  for (const tradeType of typeOrder) {

    const legOv = cfg.typeOverrides?.[tradeType] ?? {};
    const effectiveTpMode = resolveEffectiveTpMode({
      requestedTpMode,
      legTpMode: legOv.tpMode,
      strategyTpMode: cfg.tpMode,
    });
    const typeConfig = {
      ...cfg,

      ...legOv,
      // Explicit FE/API selection wins over the leg's strategy default.
      tpMode: effectiveTpMode,
      higherTf: legOv.higherTf || TYPE_TF_HTF[tradeType] || cfg.higherTf,
      riskPerTrade: applyLegRiskShare(
        riskShareForType(tradeType, riskTypeOrder, cfg.riskPerTrade ?? 0.01, cfg.typeRiskWeights),
        legOv,
      ),
      tradeType,
      activeComponents: [tradeType],
      entryTf: tradeType === "Swing" ? "4h"
        : tradeType === "Intraday" ? "15m"
          : tradeType === "Scalping" ? "5m"
            : cfg.entryTf,
    };
    const entryCandles = opts.entryCandles?.[tradeType];
    const htfCandles   = opts.htfCandles?.[tradeType];

    if (!entryCandles?.length || entryCandles.length < 60) {
      perTypeStats[tradeType] = { skipped: true, reason: "Insufficient candles" };
      continue;
    }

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
    );

    for (const t of typeResult.trades) {
      allTrades.push({ ...t, component: tradeType, tradeType });
    }
    perTypeStats[tradeType] = {
      trades: typeResult.trades.length,
      wins: typeResult.trades.filter(t => t.result === "win").length,
      entryBars: entryCandles.length,
      htfBars: htfCandles?.length ?? 0,
      // Execution-stage funnel — how PASSED (strategy-gate) signals turn into
      // opened positions. Surfaces the blind spot between detectSignal and the
      // position open (e.g. the ATR relative gate eating every signal on real data).
      execAblation: typeResult.execAblation ?? null,
      // Per-strategy (active racer) indicator funnel — TS/MD/BS strategies now
      // surface THEIR own gate breakdown, mirroring the AF path.
      ablation: typeResult.ablation ?? null,
      ablationKey: typeResult.ablationKey ?? null,
    };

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
  const multiMarginModel = opts.marginModel || cfg.marginModel || "coin_m";
  const multiReferencePrice = Number(
    Object.values(opts.entryCandles || {}).find((rows) => rows?.length)?.[0]?.close || 100_000,
  );
  const ledgerStartCapital = multiMarginModel === "coin_m"
    ? startCapital / Math.max(1, multiReferencePrice)
    : startCapital;
  const reconciledPerTypeStats = gateApplied
    ? _refreshPerTypeStatsFromTrades(perTypeStats, finalTrades, ledgerStartCapital)
    : perTypeStats;

  const { equity, stats } = _computeTripleStats(finalTrades, ledgerStartCapital);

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
      mode: `multi-tf (${typeOrder.join("+")})`,
      perTypeStats: reconciledPerTypeStats,
      grokGate: !!opts.grokGate,
      grokStats: grokResult?.stats ?? null,
      ragGate: !!opts.ragGate,
      ragStats: ragResult?.stats ?? null,
      exchange: feeModel.exchange,
      exchangeLabel: feeModel.exchangeLabel,
      marginModel: multiMarginModel,
      marginUnit: multiMarginModel === "coin_m" ? "BTC" : "USDT",
      pnlCurrency: multiMarginModel === "coin_m" ? "BTC" : "USDT",
      quantityUnit: multiMarginModel === "coin_m" ? "USD" : "base",
      capitalInput: startCapital,
      capitalInputCurrency: multiMarginModel === "coin_m" ? "USD" : "USDT",
      referencePrice: multiReferencePrice,
      feeSchedule: {
        takerFeeRate: feeModel.takerFeeRate,
        makerFeeRate: feeModel.makerFeeRate,
        fundingRate8h: feeModel.fundingRate8h,
      },
    },
  };
}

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
  htfStrengthAtIndex,
  runRealBacktest,
  runMultiTypeBacktest,
  mergeTypeOverrides,
  mergeBacktestCfg,
  resolveEffectiveTpMode,
  resolveBacktestStrategyDefaults,
  formatStrategyFunnel,
  formatExecSection,
  resolveAblationStrategyKey,
  getAblationSchemaFor,
  resolveFeeModel,
  estimateFundingCost,
  _computeTripleStats,
  _refreshPerTypeStatsFromTrades,
  _applyGrokGate,
  _applyRagGate,
  _resolveRagStrategyFilterKeys,
  _ragScoreFromOutcomes,
  RAG_MIN_SUPPORT,
  resolveMdCombination,
  resolveTradeDisplayName,
  extractMdMrEnrichment,
  extractMdSdEnrichment,
  extractMdSaEnrichment,
  extractAfVsaEnrichment,
  extractAfWyckoffEnrichment,
  extractStrategyMlEnrichment,
};
