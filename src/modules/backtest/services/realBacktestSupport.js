// ─────────────────────────────────────────────────────────────────────────────
// realBacktestSupport.js — shared configuration resolution, signal-meta
// enrichment, cost model and HTF index helpers for the server-side backtest.
// Extracted from RealStrategyBacktestService.js (behavior unchanged).
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");
const { STRATEGIES, resolveStrategyDefaults } = require("#config/strategyDefaults.js");
const { normalizeSmcParams } = require("../../../core/strategy-engine/af/smcParamCompat");
const { resolveFeeSchedule } = require("../../../shared/constants/exchangeFeeSchedules");
const { enrichMetaWithGradedScore } = require("../../../core/strategy-engine/scoring/ComponentScoringEngine");
const { resolveEntryReasons } = require("../../../shared/csv/strategyReasonFormatters");
const { buildBacktestEntryContext } = require("../../analytics/domain/engineTradeMlAdapter");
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
  extractSmcEnrichment,
  extractBrEnrichment,
  extractGradedScoreEnrichment,
  ALL_ML_ENRICH_KEYS,
} = require("../../../shared/csv/strategyMlEnrichment");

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
const BR_COMPONENTS = new Set(["BREAKOUT_RETEST", "ICT_STYLE_TRADING", "LIQUIDATION_SQUEEZE"]);
const TF_COMPONENTS = new Set(["TREND_FOLLOWING", "MARKET_STRUCTURE", "AUCTION_MARKET_THEORY"]);
const SMC_COMPONENTS = new Set(["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"]);

const isMRKey = (k) => {
  const n = normalizeStrategyKey(String(k || "").toUpperCase());
  return MR_COMPONENTS.has(n)
    || ["SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"].includes(String(k || "").toUpperCase());
};
const isBRKey = (k) => {
  const u = String(k || "").toUpperCase();
  const n = normalizeStrategyKey(u);
  return BR_COMPONENTS.has(n)
    || ["BREAKOUT_TRADING", "ICT", "LIQUIDATION_SQUEEZE"].includes(u);
};
const isTFKey = (k) => TF_COMPONENTS.has(normalizeStrategyKey(String(k || "").toUpperCase()));
const isSmcKey = (k) => {
  const n = normalizeStrategyKey(String(k || "").toUpperCase());
  return SMC_COMPONENTS.has(n) || n === "ADAPTIVE_FUSION";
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
  return normalizeSmcParams({
    ...base,
    ...optsRest,
    typeOverrides: mergeTypeOverrides(base?.typeOverrides, optsTypeOverrides),
    makerFeeRate: opts.makerFeeRate ?? feeModel.makerFeeRate,
    fundingRate8h: feeModel.fundingRate8h,
    _feeModel: feeModel,
  });
}

/**
 * Resolve the effective exit mode for one backtest leg.
 *
 * `tpMode` from the FE is a run-level/user choice, while Wyckoff's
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

/** Normalize FE/BE AF component aliases to canonical racer keys. */
function _normalizeAfRacerKeys(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  const out = new Set();
  for (const c of raw) {
    const k = normalizeStrategyKey(String(c || "").toUpperCase());
    if (k === "SMART_MONEY_CONCEPTS" || String(c || "").toUpperCase() === "SMC") {
      out.add("SMART_MONEY_CONCEPTS");
    } else if (k === "WYCKOFF") {
      out.add("WYCKOFF");
    } else if (k === "VOLUME_SPREAD_ANALYSIS" || k === "VSA") {
      out.add("VOLUME_SPREAD_ANALYSIS");
    }
  }
  return [...out];
}

function _resolveAfActiveRacers(config = {}) {
  return _normalizeAfRacerKeys(
    config.afActiveRacers || config.afActiveVoters || config.selectedComponents,
  );
}

/** VSA-only job — standalone key or FE collapse to SMART_MONEY_CONCEPTS engine. */
function _isVsaOnlyJob(strategyKey, config = {}) {
  if (strategyKey === "VOLUME_SPREAD_ANALYSIS") return true;
  if (!isSmcKey(strategyKey)) return false;
  const active = _resolveAfActiveRacers(config);
  return active.length === 1 && active[0] === "VOLUME_SPREAD_ANALYSIS";
}

/** Wyckoff-only job — standalone key or FE collapse to SMART_MONEY_CONCEPTS engine. */
function _isWyckoffOnlyJob(strategyKey, config = {}) {
  if (strategyKey === "WYCKOFF") return true;
  if (!isSmcKey(strategyKey)) return false;
  const active = _resolveAfActiveRacers(config);
  return active.length === 1 && active[0] === "WYCKOFF";
}

function _afRacersIncludeVsa(config = {}) {
  return _resolveAfActiveRacers(config).includes("VOLUME_SPREAD_ANALYSIS");
}

/**
 * Backtest SSOT: merge component leg overrides when FE collapses racers into umbrella
 * engine keys.
 * - VSA gates live in STRATEGIES.VOLUME_SPREAD_ANALYSIS (not SMART_MONEY_CONCEPTS).
 * - Wyckoff partial-bank / blockedUtcHours / risk ladder live in STRATEGIES.WYCKOFF.
 * Without remount, Advance "Wyckoff" (engine=SMC + selectedComponents=[WYCKOFF])
 * silently runs SMC geometry → WR/PnL diverge from CLI strategyKey=WYCKOFF.
 */
function resolveBacktestStrategyDefaults(strategyKey, config = {}) {
  const base = resolveStrategyDefaults(strategyKey);

  // Pure remount — do NOT overlay SMC typeOverrides (would wipe tpMode:partial,
  // blockedUtcHours, makerEntry, Wyckoff ATR floors). Client opts still merge later
  // via mergeBacktestCfg(base, opts.config).
  if (_isWyckoffOnlyJob(strategyKey, config)) {
    return { ...resolveStrategyDefaults("WYCKOFF") };
  }

  const vsaDefaults = STRATEGIES.VOLUME_SPREAD_ANALYSIS;
  if (!vsaDefaults) return base;

  if (_isVsaOnlyJob(strategyKey, config)) {
    const vsaBase = resolveStrategyDefaults("VOLUME_SPREAD_ANALYSIS");
    return {
      ...vsaBase,
      typeOverrides: mergeTypeOverrides(vsaBase.typeOverrides, base.typeOverrides),
    };
  }

  if (_afRacersIncludeVsa(config) && isSmcKey(strategyKey)) {
    return {
      ...base,
      typeOverrides: mergeTypeOverrides(base.typeOverrides, vsaDefaults.typeOverrides),
    };
  }

  return base;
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

/**
 * Resolve BS race participants from Advance selectedComponents.
 */
function resolveBsCombination(cfg = {}) {
  const mode = String(cfg.bsCombinationMode || "race").toLowerCase();
  const comps = cfg.selectedComponents || cfg.activeStrategyComponents || null;
  const bsComps = Array.isArray(comps)
    ? comps.filter((c) => isBRKey(c))
    : [];
  const upper = bsComps.map((c) => String(c).toUpperCase());
  const selectedComponents = upper.length
    ? upper.map((c) => {
      if (c === "BREAKOUT_TRADING") return "BREAKOUT_RETEST";
      if (c === "ICT") return "ICT_STYLE_TRADING";
      if (c === "LIQUIDATION_SQUEEZE") return "LIQUIDATION_SQUEEZE";
      return normalizeStrategyKey(c);
    }).filter((c) => BR_COMPONENTS.has(c))
    : null;
  return {
    bsCombinationMode: mode === "single" || mode === "pipeline" ? "single" : mode,
    selectedComponents,
    bsActiveRacers: selectedComponents || cfg.bsActiveRacers || null,
  };
}

/** Sprint 14: BREAKOUT_RETEST enrichment for CSV / WinPredictor (from getLastSignalMeta). */
function extractBsBrEnrichment(meta) {
  if (!meta) return {};
  return {
    bbSqueezeWidthAtr: meta.bbSqueezeWidthAtr ?? null,
    breakoutVolumeRatio: meta.breakoutVolumeRatio ?? null,
    retestDepthAtr: meta.retestDepthAtr ?? null,
    rejectionWickPct: meta.rejectionWickPct ?? null,
    consolidationBars: meta.consolidationBars ?? null,
    breakoutCandleAtr: meta.breakoutCandleAtr ?? null,
    bbWidth: meta.bbWidth ?? meta.squeezeWidthPct ?? null,
    volumeRatio: meta.volumeRatio ?? meta.breakoutVolumeRatio ?? null,
  };
}


/**
 * Resolve the winning racer/component key for trade attribution.
 * Never treat trade-leg names (Scalping/Intraday/Swing) as strategy components.
 * Prefer explicit winningComponent / afRace / getLastRaceMeta over stale meta.component
 * (Wyckoff evaluate always stamps component:"WYCKOFF" even when SMC wins the race).
 */
function resolveWinningComponentKey(meta, strategy, strategyKey) {
  if (meta?.winningComponent) return meta.winningComponent;
  if (meta?.afRace?.winningComponent) return meta.afRace.winningComponent;
  const raceMeta = typeof strategy?.getLastRaceMeta === "function"
    ? strategy.getLastRaceMeta()
    : null;
  if (raceMeta?.winningComponent) return raceMeta.winningComponent;
  const comp = meta?.component;
  if (comp && !TRADE_LEG_NAMES.has(comp)) {
    const n = normalizeStrategyKey(String(comp).toUpperCase());
    if (n && n !== "ADAPTIVE_FUSION") return n;
  }
  return strategyKey;
}

/** Sprint 16: enrich signal meta with graded 0-100 score (live/backtest parity). */
function resolveEnrichedSignalMeta(strategy, strategyKey, rawMeta = null, tradeType = null) {
  const signalMeta = typeof strategy?.getLastSignalMeta === "function"
    ? strategy.getLastSignalMeta()
    : null;
  // AF detectSignalMulti attaches gate/race overlays on multi.meta; merge with
  // getLastSignalMeta() so Wyckoff/VSA ML fields propagate to positions/CSV.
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

  // SMC multi-leg detection already calculates the canonical graded score
  // before applying the per-leg confidence floor. Preserve that exact score
  // here. Re-scoring the merged meta loses sequence-only fields and produced
  // a different (usually lower) score in CSV/RAG than the entry gate used.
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

/** Drop null/empty enrichment keys so later spreads do not clobber computed mlFeatures. */
function definedEnrichmentOnly(obj) {
  if (!obj || typeof obj !== "object") return {};
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v != null && v !== ""),
  );
}

/** Sprint 15 + Sprint 16: collect all strategy ML enrichments from signal meta. */
function extractStrategyMlEnrichment(meta) {
  if (!meta) return {};
  return {
    ...extractSmcEnrichment(meta),
    ...extractBrEnrichment(meta),
    ...extractGradedScoreEnrichment(meta),
    ...extractTsTfEnrichment(meta),
    ...extractTsMsEnrichment(meta),
    ...extractTsVpEnrichment(meta),
    ...extractMdMrEnrichment(meta),
    ...extractMdSdEnrichment(meta),
    ...extractMdSaEnrichment(meta),
    ...extractBsIctEnrichment(meta),
    ...extractBsLsEnrichment(meta),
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
  if (position?.tfSnapshot) Object.assign(tradeObj, position.tfSnapshot);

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

/**
 * Resolve TS combination mode + racer set from Advance selectedComponents.
 *
 * Sprint 12 default: race-to-confirm (independent TREND_FOLLOWING / MARKET_STRUCTURE / AUCTION_MARKET_THEORY).
 * Gate flags only apply when tsCombinationMode is "gate" or "hybrid".
 */
function resolveTsCombination(cfg = {}) {
  const mode = String(cfg.tsCombinationMode || "race").toLowerCase();
  const comps = cfg.selectedComponents || cfg.activeStrategyComponents || null;
  const tsComps = Array.isArray(comps)
    ? comps.filter((c) => isTFKey(c))
    : [];
  const upper = tsComps.map((c) => normalizeStrategyKey(String(c).toUpperCase()));
  const selectedComponents = upper.length ? upper.filter((c) => TF_COMPONENTS.has(c)) : null;

  // Legacy gate-flag resolution (only meaningful for gate/hybrid modes).
  let tsUseStructureGate = cfg.tsUseStructureGate;
  let tsUseVwapPrecision = cfg.tsUseVwapPrecision;
  if (upper.length) {
    const onlyTrigger = upper.every((c) => c === "TREND_FOLLOWING");
    if (onlyTrigger) {
      tsUseStructureGate = false;
      tsUseVwapPrecision = false;
    } else if (mode === "gate" || mode === "layering" || mode === "hybrid") {
      tsUseStructureGate = upper.includes("MARKET_STRUCTURE");
      tsUseVwapPrecision = upper.includes("AUCTION_MARKET_THEORY");
    }
  }

  return {
    tsCombinationMode: mode === "layering" ? "gate" : mode,
    selectedComponents,
    tsUseStructureGate,
    tsUseVwapPrecision,
  };
}

/** @deprecated Use resolveTsCombination — kept for older callers/tests. */
function resolveTsLayerFlags(cfg = {}) {
  const r = resolveTsCombination(cfg);
  return {
    tsUseStructureGate: r.tsUseStructureGate,
    tsUseVwapPrecision: r.tsUseVwapPrecision,
  };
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
      const tsMode = String(cfg.tsCombinationMode || "race").toLowerCase();
      const afMode = String(cfg.afCombinationMode || "race").toLowerCase();
      const isTs = comps.some((c) => isTFKey(c));
      const isAf = comps.some((c) => isSmcKey(c));
      if (isTs && tsMode === "race") return `Trend Surge race (${labels.join(", ")})`;
      if (isAf && afMode === "race") return `Adaptive Fusion race (${labels.join(", ")})`;
      const mdMode = String(cfg.mdCombinationMode || "race").toLowerCase();
      const bsMode = String(cfg.bsCombinationMode || "race").toLowerCase();
      const isMd = comps.some((c) => isMRKey(c));
      const isBs = comps.some((c) => isBRKey(c));
      if (isMd && mdMode === "race") return `Mean Drift race (${labels.join(", ")})`;
      if (isBs && bsMode === "race") return `Breakout Storm race (${labels.join(", ")})`;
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

module.exports = {
  htfTrendAtIndex,
  htfStrengthAtIndex,
  TRADE_LEG_NAMES,
  LEG_ABC,
  resolvePositionTradeLeg,
  scalarIndicator,
  MR_COMPONENTS,
  BR_COMPONENTS,
  TF_COMPONENTS,
  SMC_COMPONENTS,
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
  MS_PER_8H,
  resolveFeeModel,
  estimateFundingCost,
  buildHtfIndexPointer,
  isoOf,
  withBacktestEntryContext,
};
