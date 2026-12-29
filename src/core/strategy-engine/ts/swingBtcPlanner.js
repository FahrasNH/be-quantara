/**
 * swingBtcPlanner.js — pure, deterministic Swing BTC profile planner.
 *
 * Implements the plan API from docs/SWING_TREND_FOLLOWING_BTC_IMPLEMENTATION.md:
 *   - profile/reason validation (fail-closed),
 *   - stop = clamp(atrStopMultiple × ATR4H, minStopPct..maxStopPct of entry),
 *   - target = takeProfitPct of entry,
 *   - tick quantization of both levels + recomputed RR/risk from final levels,
 *   - step-floored quantity within the effective risk budget (no silent minQty
 *     bump), fee-edge gate and additive metadata.
 *
 * The planner never reads market data, global state or environment variables.
 * All decisions come from the explicit input snapshot.
 */

"use strict";

const {
  getSwingBtcProfile,
  canonicalizeSwingBtcSymbol,
  normalizeSwingBtcTradeType,
  computeSwingBtcEffectiveRiskFraction,
} = require("./swingBtcProfiles");
const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");
const { evaluateFeeEdgeGate } = require("../../risk-engine/entryRiskGates");

const SWING_BTC_REASON_CODES = Object.freeze({
  PROFILE_DISABLED: "PROFILE_DISABLED",
  PROFILE_SYMBOL_UNSUPPORTED: "PROFILE_SYMBOL_UNSUPPORTED",
  PROFILE_TRADE_TYPE_CONFLICT: "PROFILE_TRADE_TYPE_CONFLICT",
  PROFILE_STALE_DATA: "PROFILE_STALE_DATA",
  PROFILE_WARMUP: "PROFILE_WARMUP",
  PROFILE_WEEKLY_TREND_MISMATCH: "PROFILE_WEEKLY_TREND_MISMATCH",
  PROFILE_WEEKLY_ADX_LOW: "PROFILE_WEEKLY_ADX_LOW",
  PROFILE_REGIME_UNKNOWN: "PROFILE_REGIME_UNKNOWN",
  PROFILE_REGIME_NOT_TRANSITION: "PROFILE_REGIME_NOT_TRANSITION",
  PROFILE_INVALID_ATR: "PROFILE_INVALID_ATR",
  PROFILE_INVALID_LEVELS: "PROFILE_INVALID_LEVELS",
  PROFILE_FEE_EDGE: "PROFILE_FEE_EDGE",
  PROFILE_POSITION_ALREADY_OPEN: "PROFILE_POSITION_ALREADY_OPEN",
  PROFILE_BELOW_MINIMUM_SIZE: "PROFILE_BELOW_MINIMUM_SIZE",
  PROFILE_RISK_LIMIT: "PROFILE_RISK_LIMIT",
  // Additional measurable reasons for the remaining spec gates.
  PROFILE_VOLUME_LOW: "PROFILE_VOLUME_LOW",
  PROFILE_VOLATILITY_LOW: "PROFILE_VOLATILITY_LOW",
});

const R = SWING_BTC_REASON_CODES;

function reject(profileId, profileVersion, reasonCode) {
  return {
    status: "REJECTED",
    reasonCode,
    profileId: profileId ?? null,
    profileVersion: profileVersion ?? null,
  };
}

function toFiniteNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstFinite(...values) {
  for (const value of values) {
    const n = toFiniteNumber(value);
    if (n != null) return n;
  }
  return null;
}

function nonNegative(value) {
  const n = toFiniteNumber(value);
  return n != null && n > 0 ? n : 0;
}

function roundToDecimals(value, decimals) {
  if (!Number.isFinite(value)) return value;
  return Number(value.toFixed(decimals));
}

/** Number of decimal places required to represent a positive step exactly. */
function stepDecimals(step) {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  const expString = step.toExponential();
  const [mantissa, expPart] = expString.split("e");
  const exponent = parseInt(expPart || "0", 10);
  const fractionDigits = (mantissa.split(".")[1] || "").length;
  return Math.max(0, fractionDigits - exponent);
}

/**
 * Quantize a positive price/quantity to a step using integer unit math.
 * mode: "nearest" (default) | "floor" | "ceil" | "down" (toward zero) | "up".
 */
function quantizeToStep(value, step, mode = "nearest") {
  const n = Number(value);
  const s = Number(step);
  if (!Number.isFinite(n)) return n;
  if (!(s > 0) || !Number.isFinite(s)) return n;
  const ratio = n / s;
  let units;
  if (mode === "floor" || mode === "down") units = Math.floor(ratio + 1e-12);
  else if (mode === "ceil" || mode === "up") units = Math.ceil(ratio - 1e-12);
  else units = Math.round(ratio);
  const decimals = stepDecimals(s);
  const result = Number((units * s).toFixed(decimals));
  return Object.is(result, -0) ? 0 : result;
}

function quantizePriceToTick(price, tickSize, mode = "nearest") {
  return quantizeToStep(price, tickSize, mode);
}

function floorToStep(value, stepSize) {
  return quantizeToStep(value, stepSize, "floor");
}

function normalizeContractRules(contract) {
  const c = contract && typeof contract === "object" ? contract : {};
  const tickSize = nonNegative(firstFinite(c.tickSize, c.priceTick, c.tick, c.tick_size));
  const stepSize = nonNegative(firstFinite(c.stepSize, c.lotSize, c.qtyStep, c.quantityStep, c.step_size));
  const minQty = nonNegative(firstFinite(c.minQty, c.minOrderQty, c.minLot, c.min_qty, c.minOrderSize));
  const minNotional = nonNegative(firstFinite(c.minNotional, c.minNotionalValue, c.minOrderValue, c.min_notional));
  const maxQtyRaw = firstFinite(c.maxQty, c.maxOrderQty, c.max_qty);
  const maxQty = maxQtyRaw != null && maxQtyRaw > 0 ? maxQtyRaw : null;
  const rawPricePrecision = toFiniteNumber(firstFinite(c.pricePrecision, c.tickPrecision));
  const rawQtyPrecision = toFiniteNumber(firstFinite(
    c.qtyPrecision,
    c.quantityPrecision,
    c.amountPrecision,
    c.stepPrecision,
  ));
  // Derive explicit decimal steps from precisions when tick/step are absent.
  const derivedTick = tickSize > 0
    ? tickSize
    : (rawPricePrecision != null && rawPricePrecision >= 0 ? Number(`1e-${Math.floor(rawPricePrecision)}`) : 0);
  const derivedStep = stepSize > 0
    ? stepSize
    : (rawQtyPrecision != null && rawQtyPrecision >= 0 ? Number(`1e-${Math.floor(rawQtyPrecision)}`) : 0);
  return {
    tickSize: derivedTick,
    stepSize: derivedStep,
    minQty,
    minNotional,
    maxQty,
    pricePrecision: rawPricePrecision,
    qtyPrecision: rawQtyPrecision,
  };
}

/** Weekly EMA/close alignment per profile rules. Returns LONG/SHORT/null. */
function classifyWeeklyBtcDirection({
  weeklyClose,
  weeklyEma9,
  weeklyEma21,
  weeklyEma50,
} = {}) {
  const close = toFiniteNumber(weeklyClose);
  const e9 = toFiniteNumber(weeklyEma9);
  const e21 = toFiniteNumber(weeklyEma21);
  const e50 = toFiniteNumber(weeklyEma50);
  if ([close, e9, e21, e50].some((v) => v == null)) return null;
  if (e9 > e21 && e21 > e50 && close > e21) return "LONG";
  if (e9 < e21 && e21 < e50 && close < e21) return "SHORT";
  return null;
}

/** Weekly data availability / warmup / ADX gate (no direction/side check). */
function checkWeeklyBtcData(profile, input = {}) {
  if (input.weeklyWarmup === true) return R.PROFILE_WARMUP;
  const weeklyBars = toFiniteNumber(input.weeklyBars);
  if (weeklyBars != null && weeklyBars < profile.weeklyMinWarmupBars) return R.PROFILE_WARMUP;
  const values = [
    input.weeklyAdx,
    input.weeklyClose,
    input.weeklyEma9,
    input.weeklyEma21,
    input.weeklyEma50,
  ];
  if (values.some((v) => toFiniteNumber(v) == null)) return R.PROFILE_WARMUP;
  if (Number(input.weeklyAdx) < profile.weeklyAdxMin) return R.PROFILE_WEEKLY_ADX_LOW;
  return null;
}

/**
 * Volatility gate from the profile eligibility table (ATR14 4H / close × 100
 * must be >= atrMinPct). Kept separate from planSwingBtcProfile so the stop
 * clamp math can be unit-tested independently; backtest/live adapters call it
 * before planning.
 */
function checkAtrVolatilityGate(profile, atr4h, price) {
  if (!profile) return null;
  const atr = toFiniteNumber(atr4h);
  const px = toFiniteNumber(price);
  if (atr == null || px == null || atr <= 0 || px <= 0) return R.PROFILE_INVALID_ATR;
  const atrPct = (atr / px) * 100;
  if (!(atrPct >= profile.atrMinPct)) return R.PROFILE_VOLATILITY_LOW;
  return null;
}

/** Daily D-1 regime gate: transition [0.50, 0.80), fail-closed on UNKNOWN. */
function checkDailyBtcTransition(profile, dailyStrengthD1, flags = {}) {
  if (flags.dailyStale === true) return R.PROFILE_STALE_DATA;
  if (flags.dailyWarmup === true) return R.PROFILE_WARMUP;
  const strength = toFiniteNumber(dailyStrengthD1);
  if (strength == null) return R.PROFILE_REGIME_UNKNOWN;
  if (!(strength >= profile.regimeMinStrength && strength < profile.regimeMaxStrengthExclusive)) {
    return R.PROFILE_REGIME_NOT_TRANSITION;
  }
  return null;
}

/** Combined pre-signal eligibility preflight (weekly + D-1 regime + ATR/vol). */
function preflightSwingBtcProfile(profile, input = {}) {
  if (!profile) return R.PROFILE_DISABLED;
  if (input.weeklyClosed === false || input.stale === true) return R.PROFILE_STALE_DATA;
  const weeklyReason = checkWeeklyBtcData(profile, input);
  if (weeklyReason) return weeklyReason;
  if (!classifyWeeklyBtcDirection(input)) return R.PROFILE_WEEKLY_TREND_MISMATCH;
  const dailyReason = checkDailyBtcTransition(profile, input.dailyStrengthD1, input);
  if (dailyReason) return dailyReason;
  return checkAtrVolatilityGate(profile, input.atr4h, input.entryPrice);
}

// Shared by the linear planner and the isolated BTC-settled research book.
function swingStopDistance(profile, entryPrice, atr4h) {
  const floor = Math.max(0, Number(profile.minStopPct) || 0) * entryPrice;
  const cap = profile.maxStopPct != null && Number.isFinite(Number(profile.maxStopPct))
    ? Number(profile.maxStopPct) * entryPrice
    : Infinity;
  return Math.min(cap, Math.max(floor, profile.atrStopMultiple * atr4h));
}

function managementModeFromTpMode(tpMode) {
  const normalized = String(tpMode ?? "").trim().toLowerCase();
  if (normalized === "partial") return "partial_sl_plus";
  return "full_sl_tp";
}

/**
 * Pure planner matching the spec's SwingProfilePlanInput / Result contract.
 *
 * Extra optional inputs (all additive, ignored when absent):
 *   profileEnabled, featureEnabled, strategyKey, activeTypes, positionAlreadyOpen,
 *   openPositions, signalClosed, signalForming, weeklyClosed, weeklyForming,
 *   stale, dataStale, decisionAt, maxDataAgeMs, weeklyWarmup, weeklyBars,
 *   dailyWarmup, dailyStale, volume, volumeSMA, volumeRatio, feeRate/perSideFee,
 *   perSideSlippage/slippage, minEdgeFeeMultiple, baseRiskFraction,
 *   transitionMultiplier, contract.
 */
function planSwingBtcProfile(input = {}) {
  const rawProfileId = typeof input.profileId === "string" ? input.profileId.trim() : "";
  const profile = getSwingBtcProfile(rawProfileId);
  const fallbackVersion = profile?.profileVersion ?? (toFiniteNumber(input.profileVersion) ?? null);
  if (!profile) return reject(rawProfileId, fallbackVersion, R.PROFILE_DISABLED);

  const profileId = profile.profileId;
  const profileVersion = profile.profileVersion;

  // The pure planner is callable for research/unit use with the spec input
  // shape (no profileEnabled field); runtime adapters enforce the catalog
  // enabled=false default + BTC_SWING_PROFILE_ENABLED flag and pass
  // profileEnabled explicitly. Unknown profiles / explicit false /
  // featureEnabled=false remain fail-closed.
  const enabledByInput = input.profileEnabled !== false;
  if (!enabledByInput || input.featureEnabled === false) {
    return reject(profileId, profileVersion, R.PROFILE_DISABLED);
  }
  if (input.profileVersion != null && Number(input.profileVersion) !== profileVersion) {
    return reject(profileId, profileVersion, R.PROFILE_DISABLED);
  }

  // Eligibility: canonical symbol + trade type/strategy + single active leg.
  const canonicalSymbol = canonicalizeSwingBtcSymbol(input.symbol);
  if (!profile.symbolAllowList.includes(canonicalSymbol)) {
    return reject(profileId, profileVersion, R.PROFILE_SYMBOL_UNSUPPORTED);
  }
  if (input.strategyKey != null) {
    const strategyKey = normalizeStrategyKey(String(input.strategyKey).trim().toUpperCase());
    if (strategyKey !== profile.strategyKey) {
      return reject(profileId, profileVersion, R.PROFILE_TRADE_TYPE_CONFLICT);
    }
  }
  if (normalizeSwingBtcTradeType(input.tradeType) !== profile.tradeType) {
    return reject(profileId, profileVersion, R.PROFILE_TRADE_TYPE_CONFLICT);
  }
  if (Array.isArray(input.activeTypes) && input.activeTypes.length > 0) {
    const normalizedTypes = input.activeTypes.map(normalizeSwingBtcTradeType);
    if (normalizedTypes.length !== 1 || normalizedTypes[0] !== profile.tradeType) {
      return reject(profileId, profileVersion, R.PROFILE_TRADE_TYPE_CONFLICT);
    }
  }
  if (input.positionAlreadyOpen === true
      || (Array.isArray(input.openPositions) && input.openPositions.length > 0)
      || (toFiniteNumber(input.openPositions) != null && Number(input.openPositions) > 0)) {
    return reject(profileId, profileVersion, R.PROFILE_POSITION_ALREADY_OPEN);
  }

  // Fresh/closed data checks (forming weekly/daily/signal bars are rejected).
  if (input.signalClosed === false || input.signalForming === true
      || input.dataClosed === false || input.weeklyClosed === false
      || input.weeklyForming === true || input.stale === true || input.dataStale === true) {
    return reject(profileId, profileVersion, R.PROFILE_STALE_DATA);
  }
  if (input.signalAt != null) {
    const signalAt = toFiniteNumber(input.signalAt)
      ?? (typeof input.signalAt === "string" ? Date.parse(input.signalAt) : null);
    if (signalAt == null || Number.isNaN(signalAt) || signalAt <= 0) {
      return reject(profileId, profileVersion, R.PROFILE_STALE_DATA);
    }
    const decisionAt = toFiniteNumber(input.decisionAt)
      ?? (typeof input.decisionAt === "string" ? Date.parse(input.decisionAt) : null);
    const maxDataAgeMs = toFiniteNumber(input.maxDataAgeMs);
    if (decisionAt != null && !Number.isNaN(decisionAt) && maxDataAgeMs != null && maxDataAgeMs >= 0
        && decisionAt - signalAt > maxDataAgeMs) {
      return reject(profileId, profileVersion, R.PROFILE_STALE_DATA);
    }
  }

  // Daily D-1 regime (warmup/stale/unknown/not-transition fail closed).
  const dailyReason = checkDailyBtcTransition(profile, input.dailyStrengthD1, {
    dailyStale: input.dailyStale === true,
    dailyWarmup: input.dailyWarmup === true,
  });
  if (dailyReason) return reject(profileId, profileVersion, dailyReason);

  // ATR validity + entry/side/level validity.
  const atr4h = toFiniteNumber(input.atr4h);
  if (atr4h == null || atr4h <= 0) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_ATR);
  }
  const entryPrice = toFiniteNumber(input.entryPrice);
  if (entryPrice == null || entryPrice <= 0) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }
  const signalClose = input.signalClose != null
    ? toFiniteNumber(input.signalClose)
    : entryPrice;
  if (signalClose == null || signalClose <= 0) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }
  const referenceEntry = signalClose;
  const side = String(input.side ?? "").trim().toUpperCase();
  if (side !== "LONG" && side !== "SHORT") {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }

  // Volatility metadata + optional caller-requested gate. The eligibility
  // gate is enforced by backtest/live adapters via checkAtrVolatilityGate so
  // the clamp (1%..5%) math remains independently testable.
  const atrPct = (atr4h / entryPrice) * 100;
  if ((input.enforceAtrMinPct === true || input.checkVolatilityGate === true)
      && !(atrPct >= profile.atrMinPct)) {
    return reject(profileId, profileVersion, R.PROFILE_VOLATILITY_LOW);
  }
  let volumeRatio = toFiniteNumber(input.volumeRatio);
  if (input.volume != null || input.volumeSMA != null) {
    const vol = toFiniteNumber(input.volume);
    const volSma = toFiniteNumber(input.volumeSMA);
    if (vol == null || volSma == null || vol <= 0 || volSma <= 0) {
      return reject(profileId, profileVersion, R.PROFILE_VOLUME_LOW);
    }
    volumeRatio = vol / volSma;
  }
  if (volumeRatio != null && volumeRatio < profile.minVolRatio) {
    return reject(profileId, profileVersion, R.PROFILE_VOLUME_LOW);
  }

  // Weekly closed-bar data, ADX ≥ 25 and EMA alignment.
  const weeklyReason = checkWeeklyBtcData(profile, input);
  if (weeklyReason) return reject(profileId, profileVersion, weeklyReason);
  const weeklyAdx = Number(input.weeklyAdx);
  const weeklyDirection = classifyWeeklyBtcDirection(input);
  if (weeklyDirection !== side) {
    return reject(profileId, profileVersion, R.PROFILE_WEEKLY_TREND_MISMATCH);
  }

  // Risk fractions (multiplier applied once when caller did not pre-compute).
  const equity = toFiniteNumber(input.equity);
  if (equity == null || equity <= 0) {
    return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
  }
  const effectiveInput = toFiniteNumber(input.effectiveRiskFraction);
  const baseInput = toFiniteNumber(input.baseRiskFraction);
  let baseRiskFraction;
  let transitionMultiplier;
  let effectiveRiskFraction;
  if (effectiveInput != null) {
    if (effectiveInput <= 0) {
      return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
    }
    effectiveRiskFraction = effectiveInput;
    baseRiskFraction = baseInput != null && baseInput > 0
      ? baseInput
      : profile.baseRiskFraction;
    const inputMultiplier = toFiniteNumber(input.transitionMultiplier);
    transitionMultiplier = inputMultiplier != null && inputMultiplier > 0
      ? inputMultiplier
      : profile.transitionMultiplier;
  } else {
    const computed = computeSwingBtcEffectiveRiskFraction(profile, {
      baseRiskFraction: baseInput,
      transitionMultiplier: input.transitionMultiplier,
    });
    if (!computed) return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
    baseRiskFraction = computed.baseRiskFraction;
    transitionMultiplier = computed.transitionMultiplier;
    effectiveRiskFraction = computed.effectiveRiskFraction;
  }
  if (!(effectiveRiskFraction > 0) || effectiveRiskFraction >= 0.5) {
    return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
  }
  const riskBudget = equity * effectiveRiskFraction;

  // Raw stop/target levels (unrounded) and RR.
  const sign = side === "LONG" ? 1 : -1;
  const rawStopDistance = swingStopDistance(profile, entryPrice, atr4h);
  if (!(rawStopDistance > 0) || !Number.isFinite(rawStopDistance)) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }
  const rawStopLoss = entryPrice - sign * rawStopDistance;
  const rawTakeProfit = entryPrice + sign * profile.takeProfitPct * entryPrice;
  const rawTpDistance = Math.abs(rawTakeProfit - entryPrice);
  if (!(rawStopLoss > 0) || !(rawTakeProfit > 0) || !(rawTpDistance > 0)) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }
  const rawPlannedRR = rawTpDistance / rawStopDistance;

  // Quantize levels to exchange tick, then recompute distances / RR / risk
  // strictly from the final rounded levels.
  const contract = normalizeContractRules(input.contract);
  const initialStopLoss = contract.tickSize > 0
    ? quantizePriceToTick(rawStopLoss, contract.tickSize, "nearest")
    : rawStopLoss;
  const initialTakeProfit = contract.tickSize > 0
    ? quantizePriceToTick(rawTakeProfit, contract.tickSize, "nearest")
    : rawTakeProfit;
  const stopDistance = Math.abs(entryPrice - initialStopLoss);
  const tpDistance = Math.abs(initialTakeProfit - entryPrice);
  const sideValid = side === "LONG"
    ? (initialStopLoss < entryPrice && initialTakeProfit > entryPrice)
    : (initialStopLoss > entryPrice && initialTakeProfit < entryPrice);
  if (!sideValid || !(stopDistance > 0) || !(tpDistance > 0)) {
    return reject(profileId, profileVersion, R.PROFILE_INVALID_LEVELS);
  }
  const plannedRR = roundToDecimals(tpDistance / stopDistance, 6);
  const stopDistancePct = stopDistance / entryPrice;

  // Fee-edge gate using final target distance.
  const nestedFees = input.fees && typeof input.fees === "object" ? input.fees : {};
  const perSideFee = nonNegative(firstFinite(
    input.perSideFee,
    input.feeRate,
    input.takerFeeRate,
    input.feeRatePerSide,
    nestedFees.perSideFee,
    nestedFees.taker,
    nestedFees.feeRate,
    nestedFees.takerFeeRate,
    profile.feeRateDefault,
  ));
  const perSideSlippage = nonNegative(firstFinite(
    input.perSideSlippage,
    input.slippage,
    input.slippagePct,
    nestedFees.slippage,
    nestedFees.perSideSlippage,
    profile.slippageDefault,
  ));
  const minEdgeFeeMultiple = firstFinite(
    input.minEdgeFeeMultiple,
    profile.minEdgeFeeMultiple,
  ) ?? 0;
  const feeEdge = evaluateFeeEdgeGate({
    price: entryPrice,
    tpDistance,
    minEdgeFeeMultiple,
    perSideFee,
    perSideSlippage,
  });
  if (!feeEdge.ok) {
    return reject(profileId, profileVersion, R.PROFILE_FEE_EDGE);
  }

  // Position sizing: risk budget / final stop distance, floored to stepSize.
  const qtyByPriceRisk = riskBudget / stopDistance;
  if (!(qtyByPriceRisk > 0) || !Number.isFinite(qtyByPriceRisk)) {
    return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
  }
  let quantity = contract.stepSize > 0
    ? floorToStep(qtyByPriceRisk, contract.stepSize)
    : Math.floor(qtyByPriceRisk * 1e8) / 1e8;
  quantity = Number.isFinite(quantity) ? quantity : 0;
  if (!(quantity > 0)) {
    return reject(profileId, profileVersion, R.PROFILE_BELOW_MINIMUM_SIZE);
  }
  if (contract.maxQty != null && quantity > contract.maxQty) {
    quantity = contract.stepSize > 0
      ? floorToStep(contract.maxQty, contract.stepSize)
      : Math.floor(contract.maxQty * 1e8) / 1e8;
    if (!(quantity > 0)) {
      return reject(profileId, profileVersion, R.PROFILE_BELOW_MINIMUM_SIZE);
    }
  }
  if (contract.minQty > 0 && quantity < contract.minQty) {
    const riskAtMinQty = contract.minQty * stopDistance;
    // Never bump to exchange minQty when that would exceed the profile budget.
    if (riskAtMinQty > riskBudget * (1 + 1e-9)) {
      return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
    }
    return reject(profileId, profileVersion, R.PROFILE_BELOW_MINIMUM_SIZE);
  }
  if (contract.minNotional > 0 && quantity * entryPrice < contract.minNotional) {
    const qtyAtMinNotional = contract.minNotional / entryPrice;
    const riskAtMinNotional = qtyAtMinNotional * stopDistance;
    if (riskAtMinNotional > riskBudget * (1 + 1e-9)) {
      return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
    }
    return reject(profileId, profileVersion, R.PROFILE_BELOW_MINIMUM_SIZE);
  }
  const riskAfterRounding = quantity * stopDistance;
  if (riskAfterRounding > riskBudget * (1 + 1e-9)) {
    return reject(profileId, profileVersion, R.PROFILE_RISK_LIMIT);
  }

  // Expected costs and net RR at target (price risk vs gross plannedRR).
  const entryNotional = quantity * entryPrice;
  const exitNotionalAtTp = quantity * initialTakeProfit;
  const expectedFees = entryNotional * perSideFee + exitNotionalAtTp * perSideFee;
  const expectedSlippage = entryNotional * perSideSlippage + exitNotionalAtTp * perSideSlippage;
  const totalExpectedCosts = expectedFees + expectedSlippage;
  const grossRewardAtTp = tpDistance * quantity;
  const grossRiskAtSl = stopDistance * quantity;
  const netExpectedRR = (grossRiskAtSl + totalExpectedCosts) > 0
    ? roundToDecimals((grossRewardAtTp - totalExpectedCosts) / (grossRiskAtSl + totalExpectedCosts), 6)
    : null;

  return {
    status: "READY",
    profileId,
    profileVersion,
    profileStatus: profile.status,
    side,
    referenceEntry,
    entryPrice,
    atr4h,
    dailyStrengthD1: Number(input.dailyStrengthD1),
    weeklyAdx,
    stopDistance,
    initialStopLoss,
    initialTakeProfit,
    plannedRR,
    effectiveRiskFraction,
    riskBudget,
    quantity,
    expectedFees,
    // Additive audit metadata.
    baseRiskFraction,
    transitionMultiplier,
    transitionMultiplierMode: profile.transitionMultiplierMode || "once",
    atrStopMultiple: profile.atrStopMultiple,
    takeProfitPct: profile.takeProfitPct,
    minStopPct: profile.minStopPct,
    maxStopPct: profile.maxStopPct,
    stopDistancePct,
    tpDistance,
    rawStopDistance,
    rawTakeProfitDistance: rawTpDistance,
    rawStopLoss,
    rawTakeProfit,
    rawPlannedRR,
    quantityByPriceRisk: qtyByPriceRisk,
    riskAfterRounding,
    expectedSlippage,
    netExpectedRR,
    feeRate: perSideFee,
    perSideSlippage,
    minEdgeFeeMultiple,
    feeEdgePassed: true,
    contract,
    canonicalSymbol,
    regimeD1: profile.regimeRequired,
    volumeRatio,
    atrPct,
    weeklyClose: Number(input.weeklyClose),
    weeklyEma9: Number(input.weeklyEma9),
    weeklyEma21: Number(input.weeklyEma21),
    weeklyEma50: Number(input.weeklyEma50),
    exitMode: profile.exitMode,
    entryMode: profile.entryMode,
    managementMode: input.managementMode ?? null,
    reasonCodes: [],
  };
}

module.exports = {
  swingStopDistance,
  SWING_BTC_REASON_CODES,
  planSwingBtcProfile,
  planSwingProfile: planSwingBtcProfile,
  classifyWeeklyBtcDirection,
  checkWeeklyBtcData,
  checkAtrVolatilityGate,
  checkDailyBtcTransition,
  preflightSwingBtcProfile,
  normalizeContractRules,
  quantizePriceToTick,
  quantizeToStep,
  floorToStep,
  stepDecimals,
  managementModeFromTpMode,
};
