/**
 * swingBtcProfileAdapter.js — shared snapshot/context helpers for the opt-in
 * Swing BTC research profiles (backtest + BotEngine dry-run/live hook).
 *
 * Pure helpers only: callers fetch candles and pass closed arrays / cached
 * daily trend data. Nothing here mutates global strategy state.
 */

"use strict";

const { calcEMA, calcADX } = require("../../analytics-engine/indicators");
const {
  computeSwingBtcEffectiveRiskFraction,
  computeSwingBtcConfigHash,
  resolveSwingBtcProfileActivation,
  canonicalizeSwingBtcSymbol,
} = require("./swingBtcProfiles");
const { managementModeFromTpMode } = require("./swingBtcPlanner");

/**
 * Weekly indicators for profile rules (EMA9/21/50 + ADX14) computed from the
 * supplied weekly candles. Callers must pick the last CLOSED weekly index.
 */
function computeWeeklyIndicators(weeklyCandles) {
  if (!Array.isArray(weeklyCandles) || weeklyCandles.length === 0) return null;
  const closes = weeklyCandles.map((c) => Number(c.close));
  const highs = weeklyCandles.map((c) => Number(c.high));
  const lows = weeklyCandles.map((c) => Number(c.low));
  if (closes.some((v) => !Number.isFinite(v))) return null;
  const adx = calcADX(highs, lows, closes, 14).adx;
  return {
    closes,
    highs,
    lows,
    ema9: calcEMA(closes, 9),
    ema21: calcEMA(closes, 21),
    ema50: calcEMA(closes, 50),
    adx,
    length: weeklyCandles.length,
  };
}

/**
 * Last candle whose full interval closed by decisionAt (timestamp + interval
 * <= decisionAt). Prevents using a still-forming weekly/higher-TF candle.
 */
function lastClosedCandleIndex(candles, intervalMs, decisionAt = Date.now()) {
  if (!Array.isArray(candles) || !candles.length) return -1;
  if (!(Number(intervalMs) > 0)) return candles.length - 1;
  const limit = Number(decisionAt);
  if (!Number.isFinite(limit)) return candles.length - 1;
  for (let i = candles.length - 1; i >= 0; i--) {
    const ts = Number(candles[i]?.timestamp ?? candles[i]?.openTime ?? candles[i]?.time);
    if (Number.isFinite(ts) && ts + intervalMs <= limit + 1) return i;
  }
  return -1;
}

/**
 * Best-effort CCXT market metadata → ContractRules for live sizing checks.
 * Falls back to null when markets are not loaded (caller may supply config.contract).
 */
function resolveContractRulesFromClient(client, symbol) {
  const markets = client?.exchange?.markets;
  if (!markets || typeof markets !== "object") return null;
  const canonical = canonicalizeSwingBtcSymbol(symbol);
  const isUsd = canonical === "BTCUSD";
  const base = canonical.startsWith("BTC") ? "BTC" : null;
  if (!base) return null;
  const quoteWanted = isUsd ? "USD" : "USDT";
  let market = null;
  for (const m of Object.values(markets)) {
    if (!m || typeof m !== "object") continue;
    if (String(m.base || "").toUpperCase() !== base) continue;
    if (String(m.quote || "").toUpperCase() !== quoteWanted) continue;
    if (m.swap === false) continue;
    market = m;
    break;
  }
  if (!market) return null;
  const precisionToStep = (p) => {
    if (typeof p === "number" && Number.isFinite(p) && p >= 0) return Number(`1e-${Math.floor(p)}`);
    return 0;
  };
  const tickSize = precisionToStep(market.precision?.price);
  const stepSize = precisionToStep(market.precision?.amount);
  const minQty = Number(market.limits?.amount?.min);
  const minNotional = Number(market.limits?.cost?.min);
  return {
    tickSize: tickSize > 0 ? tickSize : 0,
    stepSize: stepSize > 0 ? stepSize : 0,
    minQty: Number.isFinite(minQty) && minQty > 0 ? minQty : 0,
    minNotional: Number.isFinite(minNotional) && minNotional > 0 ? minNotional : 0,
  };
}

/** Extract planner weekly fields at a closed weekly index. */
function weeklyValuesAtIndex(weeklyIndicators, index) {
  if (!weeklyIndicators || !Number.isInteger(index) || index < 0) {
    return {
      weeklyAdx: null,
      weeklyClose: null,
      weeklyEma9: null,
      weeklyEma21: null,
      weeklyEma50: null,
      weeklyBars: 0,
    };
  }
  return {
    weeklyAdx: weeklyIndicators.adx?.[index] ?? null,
    weeklyClose: weeklyIndicators.closes?.[index] ?? null,
    weeklyEma9: weeklyIndicators.ema9?.[index] ?? null,
    weeklyEma21: weeklyIndicators.ema21?.[index] ?? null,
    weeklyEma50: weeklyIndicators.ema50?.[index] ?? null,
    weeklyBars: index + 1,
  };
}

/**
 * Map getDailyRegimeDetailsForDate() output to planner daily fields.
 * Warmup (EMA21 not ready) is passed as null strength + dailyWarmup=true so
 * the planner fails with PROFILE_WARMUP instead of treating 0 as CHOP.
 */
function mapDailyDetailToProfileInput(detail) {
  if (!detail) {
    return { dailyStrengthD1: null, dailyWarmup: false, dailyStale: false };
  }
  const warmup = detail.warmup === true;
  return {
    dailyStrengthD1: warmup ? null : detail.strength,
    dailyWarmup: warmup,
    dailyStale: detail.stale === true,
  };
}

/** Resolve the explicitly requested profileId (top-level or Swing leg override). */
function resolveRequestedSwingBtcProfileId({ opts = {}, config = {}, tradeType = "Swing" } = {}) {
  const direct = opts.profileId ?? config?.profileId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const leg = tradeType ? config?.typeOverrides?.[tradeType] : null;
  if (typeof leg?.profileId === "string" && leg.profileId.trim()) return leg.profileId.trim();
  return null;
}

/** Resolve activation for a backtest/live run. Flag-off => inactive/ignored. */
function resolveSwingBtcActivationForRun({
  opts = {},
  config = {},
  strategyKey,
  tradeType,
  activeTypes = null,
  symbol = null,
  env = process.env,
} = {}) {
  const profileId = resolveRequestedSwingBtcProfileId({ opts, config, tradeType: tradeType || "Swing" });
  return resolveSwingBtcProfileActivation({
    profileId,
    strategyKey,
    tradeType,
    symbol: symbol ?? opts.symbol ?? config?.symbol ?? null,
    activeTypes,
    env,
  });
}

/**
 * Build the active profile context: effective risk computed ONCE from the
 * implicit/explicit Swing absolute base override × transition multiplier.
 */
function createSwingBtcProfileContext(activation, {
  config = {},
  legOverrides = {},
  contract = null,
  managementMode = null,
} = {}) {
  if (!activation?.active || !activation.profile) return null;
  const profile = activation.profile;
  const explicitBase = Number(legOverrides?.riskPerTrade);
  const baseOverride = Number.isFinite(explicitBase) && explicitBase > 0 ? explicitBase : null;
  const risk = computeSwingBtcEffectiveRiskFraction(profile, {
    baseRiskFraction: baseOverride ?? undefined,
  });
  if (!risk) return null;
  const minEdgeRaw = legOverrides?.minEdgeFeeMultiple ?? config?.minEdgeFeeMultiple;
  const minEdgeFeeMultiple = Number.isFinite(Number(minEdgeRaw))
    ? Number(minEdgeRaw)
    : profile.minEdgeFeeMultiple;
  const resolvedManagement = managementMode || managementModeFromTpMode(config?.tpMode);
  const resolvedContract = contract ?? legOverrides?.contract ?? config?.contract ?? null;
  const configHash = computeSwingBtcConfigHash({
    profileId: profile.profileId,
    profileVersion: profile.profileVersion,
    profile: {
      atrStopMultiple: profile.atrStopMultiple,
      minStopPct: profile.minStopPct,
      maxStopPct: profile.maxStopPct,
      takeProfitPct: profile.takeProfitPct,
      baseRiskFraction: profile.baseRiskFraction,
      transitionMultiplier: profile.transitionMultiplier,
      weeklyAdxMin: profile.weeklyAdxMin,
      atrMinPct: profile.atrMinPct,
      minVolRatio: profile.minVolRatio,
    },
    baseRiskFraction: risk.baseRiskFraction,
    transitionMultiplier: risk.transitionMultiplier,
    effectiveRiskFraction: risk.effectiveRiskFraction,
    minEdgeFeeMultiple,
    managementMode: resolvedManagement,
    contract: resolvedContract || null,
  });
  return {
    ...activation,
    profile,
    profileId: profile.profileId,
    profileVersion: profile.profileVersion,
    baseRiskFraction: risk.baseRiskFraction,
    transitionMultiplier: risk.transitionMultiplier,
    effectiveRiskFraction: risk.effectiveRiskFraction,
    minEdgeFeeMultiple,
    contract: resolvedContract,
    managementMode: resolvedManagement,
    exitMode: profile.exitMode,
    profileConfigHash: configHash,
  };
}

/** Metadata fields recorded additively on positions/trades/results. */
function buildSwingBtcProfileMetadata(plan, context = {}, extra = {}) {
  return {
    profileId: plan.profileId,
    profileVersion: plan.profileVersion,
    profileConfigHash: context.profileConfigHash ?? null,
    regimeD1: plan.regimeD1 ?? "TRANSITION",
    dailyStrengthD1: plan.dailyStrengthD1,
    weeklyAdx: plan.weeklyAdx,
    atr4h: plan.atr4h,
    referenceEntry: plan.referenceEntry,
    entryPrice: plan.entryPrice,
    initialStopLoss: plan.initialStopLoss,
    initialTakeProfit: plan.initialTakeProfit,
    stopDistance: plan.stopDistance,
    tpDistance: plan.tpDistance,
    plannedRR: plan.plannedRR,
    baseRiskFraction: plan.baseRiskFraction,
    transitionMultiplier: plan.transitionMultiplier,
    effectiveRiskFraction: plan.effectiveRiskFraction,
    riskBudget: plan.riskBudget,
    quantity: plan.quantity,
    quantityByPriceRisk: plan.quantityByPriceRisk,
    riskAfterRounding: plan.riskAfterRounding,
    expectedFees: plan.expectedFees,
    expectedSlippage: plan.expectedSlippage,
    netExpectedRR: plan.netExpectedRR,
    exitMode: context.exitMode ?? plan.exitMode ?? null,
    managementMode: plan.managementMode ?? context.managementMode ?? null,
    reasonCodes: Array.isArray(plan.reasonCodes) ? [...plan.reasonCodes] : [],
    ...extra,
  };
}

module.exports = {
  computeWeeklyIndicators,
  weeklyValuesAtIndex,
  lastClosedCandleIndex,
  resolveContractRulesFromClient,
  mapDailyDetailToProfileInput,
  resolveRequestedSwingBtcProfileId,
  resolveSwingBtcActivationForRun,
  createSwingBtcProfileContext,
  buildSwingBtcProfileMetadata,
};
