"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SWING_BTC_PROFILES,
  SWING_BTC_PROFILE_IDS,
  SWING_BTC_PROFILE_FLAG_ENV,
  getSwingBtcProfile,
  isSwingBtcProfileFeatureEnabled,
  canonicalizeSwingBtcSymbol,
  resolveSwingBtcProfileActivation,
  computeSwingBtcEffectiveRiskFraction,
  computeSwingBtcConfigHash,
  buildSwingBtcReplayManifest,
} = require("../src/core/strategy-engine/ts/swingBtcProfiles");
const {
  SWING_BTC_REASON_CODES: R,
  planSwingBtcProfile,
  classifyWeeklyBtcDirection,
  checkAtrVolatilityGate,
  normalizeContractRules,
  quantizePriceToTick,
  floorToStep,
  preflightSwingBtcProfile,
} = require("../src/core/strategy-engine/ts/swingBtcPlanner");

const LONG_WEEKLY = Object.freeze({
  weeklyClose: 105000,
  weeklyEma9: 102000,
  weeklyEma21: 100000,
  weeklyEma50: 95000,
  weeklyAdx: 30,
});
const SHORT_WEEKLY = Object.freeze({
  weeklyClose: 95000,
  weeklyEma9: 98000,
  weeklyEma21: 100000,
  weeklyEma50: 105000,
  weeklyAdx: 30,
});

function baseInput(overrides = {}) {
  return {
    profileId: "BTC_SWING_TP5_TRANSITION_V1",
    profileVersion: 1,
    profileEnabled: true,
    symbol: "BTCUSDT",
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    activeTypes: ["Swing"],
    side: "LONG",
    signalAt: Date.UTC(2025, 0, 6, 0, 0, 0),
    signalClose: 100000,
    entryPrice: 100000,
    atr4h: 1000,
    ...LONG_WEEKLY,
    weeklyBars: 80,
    weeklyClosed: true,
    dailyStrengthD1: 0.65,
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.001, minQty: 0.001 },
    ...overrides,
  };
}

test("profile catalog: RESEARCH_ONLY / disabled defaults, reference profile params, flag off by default", () => {
  assert.deepEqual(SWING_BTC_PROFILE_IDS, [
    "BTC_SWING_TP5_TRANSITION_V1",
    "BTC_SWING_TP8_ATR1_REFERENCE",
    "BTC_SWING_TP8_TRANSITION_V1",
  ]);
  const main = getSwingBtcProfile("BTC_SWING_TP5_TRANSITION_V1");
  assert.equal(main.profileVersion, 1);
  assert.equal(main.status, "RESEARCH_ONLY");
  assert.equal(main.enabled, false);
  assert.equal(main.strategyKey, "TREND_FOLLOWING");
  assert.equal(main.tradeType, "Swing");
  assert.deepEqual(main.symbolAllowList, ["BTCUSD", "BTCUSDT"]);
  assert.equal(main.entryTimeframe, "4h");
  assert.equal(main.middleTimeframe, "4h");
  assert.equal(main.trendTimeframe, "1w");
  assert.equal(main.atrStopMultiple, 2.5);
  assert.equal(main.minStopPct, 0.01);
  assert.equal(main.maxStopPct, 0.05);
  assert.equal(main.takeProfitPct, 0.05);
  assert.equal(main.baseRiskFraction, 0.0035);
  assert.equal(main.transitionMultiplier, 0.75);
  assert.equal(main.weeklyAdxMin, 25);
  assert.equal(main.atrMinPct, 0.8);
  assert.equal(main.minVolRatio, 1.0);

  const ref = getSwingBtcProfile("BTC_SWING_TP8_ATR1_REFERENCE");
  assert.equal(ref.profileVersion, 1);
  assert.equal(ref.status, "RESEARCH_ONLY");
  assert.equal(ref.enabled, false);
  assert.equal(ref.atrStopMultiple, 1.0);
  assert.equal(ref.takeProfitPct, 0.08);
  assert.equal(ref.baseRiskFraction, 0.0035);
  assert.equal(SWING_BTC_PROFILES.BTC_SWING_TP5_TRANSITION_V1, main);

  assert.equal(SWING_BTC_PROFILE_FLAG_ENV, "BTC_SWING_PROFILE_ENABLED");
  assert.equal(isSwingBtcProfileFeatureEnabled({}), false);
  assert.equal(isSwingBtcProfileFeatureEnabled({ [SWING_BTC_PROFILE_FLAG_ENV]: "false" }), false);
  assert.equal(isSwingBtcProfileFeatureEnabled({ [SWING_BTC_PROFILE_FLAG_ENV]: "1" }), false);
  assert.equal(isSwingBtcProfileFeatureEnabled({ [SWING_BTC_PROFILE_FLAG_ENV]: "true" }), true);
});

test("feature flag gating: catalog/flag off by default, planner disabled cases, activation gate", () => {
  // Pure planner accepts the spec input shape without an enabled field, but
  // explicit disabling / unknown profile / wrong version / featureEnabled=false
  // all fail closed with PROFILE_DISABLED.
  const specShape = baseInput();
  delete specShape.profileEnabled;
  assert.equal(planSwingBtcProfile(specShape).status, "READY");

  const disabled = planSwingBtcProfile(baseInput({ profileEnabled: false }));
  assert.equal(disabled.status, "REJECTED");
  assert.equal(disabled.reasonCode, R.PROFILE_DISABLED);
  assert.equal(disabled.profileId, "BTC_SWING_TP5_TRANSITION_V1");
  assert.equal(disabled.profileVersion, 1);

  const featureOff = planSwingBtcProfile(baseInput({ featureEnabled: false }));
  assert.equal(featureOff.reasonCode, R.PROFILE_DISABLED);

  const unknown = planSwingBtcProfile(baseInput({ profileId: "UNKNOWN_PROFILE" }));
  assert.equal(unknown.status, "REJECTED");
  assert.equal(unknown.reasonCode, R.PROFILE_DISABLED);
  assert.equal(planSwingBtcProfile(baseInput({ profileId: undefined })).reasonCode, R.PROFILE_DISABLED);

  const wrongVersion = planSwingBtcProfile(baseInput({ profileVersion: 2 }));
  assert.equal(wrongVersion.status, "REJECTED");
  assert.equal(wrongVersion.reasonCode, R.PROFILE_DISABLED);

  const activationOff = resolveSwingBtcProfileActivation({
    profileId: "BTC_SWING_TP5_TRANSITION_V1",
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    symbol: "BTCUSDT",
    env: {},
  });
  assert.equal(activationOff.requested, true);
  assert.equal(activationOff.featureEnabled, false);
  assert.equal(activationOff.active, false);
});

test("acceptance: LONG entry 100k ATR 1k -> SL 97,500 / TP 105,000 / RR 2.00", () => {
  const res = planSwingBtcProfile(baseInput());
  assert.equal(res.status, "READY");
  assert.equal(res.profileId, "BTC_SWING_TP5_TRANSITION_V1");
  assert.equal(res.profileVersion, 1);
  assert.equal(res.side, "LONG");
  assert.equal(res.referenceEntry, 100000);
  assert.equal(res.entryPrice, 100000);
  assert.equal(res.atr4h, 1000);
  assert.equal(res.stopDistance, 2500);
  assert.equal(res.initialStopLoss, 97500);
  assert.equal(res.initialTakeProfit, 105000);
  assert.equal(res.plannedRR, 2);
  assert.equal(res.tpDistance, 5000);
  assert.equal(res.rawStopLoss, 97500);
  assert.equal(res.rawTakeProfit, 105000);
  assert.equal(res.rawPlannedRR, 2);
  assert.equal(res.weeklyAdx, 30);
  assert.equal(res.dailyStrengthD1, 0.65);
  assert.equal(res.regimeD1, "TRANSITION");
  assert.equal(res.exitMode, "full_sl_tp");
  assert.deepEqual(res.reasonCodes, []);
});

test("acceptance: SHORT entry 100k ATR 1k -> SL 102,500 / TP 95,000 / RR 2.00", () => {
  const res = planSwingBtcProfile(baseInput({ side: "SHORT", ...SHORT_WEEKLY }));
  assert.equal(res.status, "READY");
  assert.equal(res.side, "SHORT");
  assert.equal(res.stopDistance, 2500);
  assert.equal(res.initialStopLoss, 102500);
  assert.equal(res.initialTakeProfit, 95000);
  assert.equal(res.plannedRR, 2);
});

test("stop clamp: 2.5×ATR < 1% -> stop 1% / RR 5; > 5% -> stop 5% / RR 1", () => {
  // 2.5 × 300 = 750 < 1% of 100,000 = 1,000 → clamp to 1%
  const minLong = planSwingBtcProfile(baseInput({ atr4h: 300 }));
  assert.equal(minLong.status, "READY");
  assert.equal(minLong.stopDistance, 1000);
  assert.equal(minLong.initialStopLoss, 99000);
  assert.equal(minLong.initialTakeProfit, 105000);
  assert.equal(minLong.plannedRR, 5);

  const minShort = planSwingBtcProfile(baseInput({ side: "SHORT", ...SHORT_WEEKLY, atr4h: 300 }));
  assert.equal(minShort.status, "READY");
  assert.equal(minShort.initialStopLoss, 101000);
  assert.equal(minShort.initialTakeProfit, 95000);
  assert.equal(minShort.plannedRR, 5);

  // 2.5 × 3000 = 7500 > 5% of 100,000 = 5,000 → clamp to 5%
  const maxLong = planSwingBtcProfile(baseInput({ atr4h: 3000 }));
  assert.equal(maxLong.status, "READY");
  assert.equal(maxLong.stopDistance, 5000);
  assert.equal(maxLong.initialStopLoss, 95000);
  assert.equal(maxLong.initialTakeProfit, 105000);
  assert.equal(maxLong.plannedRR, 1);

  const maxShort = planSwingBtcProfile(baseInput({ side: "SHORT", ...SHORT_WEEKLY, atr4h: 3000 }));
  assert.equal(maxShort.status, "READY");
  assert.equal(maxShort.initialStopLoss, 105000);
  assert.equal(maxShort.initialTakeProfit, 95000);
  assert.equal(maxShort.plannedRR, 1);

  // Exact boundary ATR values: min (400 → 2.5×400 = 1000), max (2000 → 5000)
  const exactMin = planSwingBtcProfile(baseInput({ atr4h: 400 }));
  assert.equal(exactMin.stopDistance, 1000);
  assert.equal(exactMin.plannedRR, 5);
  const exactMax = planSwingBtcProfile(baseInput({ atr4h: 2000 }));
  assert.equal(exactMax.stopDistance, 5000);
  assert.equal(exactMax.plannedRR, 1);
});

test("reference profile BTC_SWING_TP8_ATR1_REFERENCE: stop 1×ATR, TP 8%", () => {
  const res = planSwingBtcProfile(baseInput({
    profileId: "BTC_SWING_TP8_ATR1_REFERENCE",
    atr4h: 1000,
  }));
  assert.equal(res.status, "READY");
  assert.equal(res.profileId, "BTC_SWING_TP8_ATR1_REFERENCE");
  assert.equal(res.initialStopLoss, 99000);
  assert.equal(res.initialTakeProfit, 108000);
  assert.equal(res.stopDistance, 1000);
  assert.equal(res.plannedRR, 8);
  assert.equal(res.effectiveRiskFraction, 0.002625);

  const shortRef = planSwingBtcProfile(baseInput({
    profileId: "BTC_SWING_TP8_ATR1_REFERENCE",
    side: "SHORT",
    ...SHORT_WEEKLY,
  }));
  assert.equal(shortRef.initialStopLoss, 101000);
  assert.equal(shortRef.initialTakeProfit, 92000);
  assert.equal(shortRef.plannedRR, 8);
});

test("regime D−1 boundaries: 0.50 accepted, 0.80 rejected, CHOP/UNKNOWN rejected", () => {
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: 0.5 })).status, "READY");
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: 0.4999 })).reasonCode, R.PROFILE_REGIME_NOT_TRANSITION);
  const at80 = planSwingBtcProfile(baseInput({ dailyStrengthD1: 0.8 }));
  assert.equal(at80.status, "REJECTED");
  assert.equal(at80.reasonCode, R.PROFILE_REGIME_NOT_TRANSITION);
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: 0.7999 })).status, "READY");
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: 1.2 })).reasonCode, R.PROFILE_REGIME_NOT_TRANSITION);

  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: null })).reasonCode, R.PROFILE_REGIME_UNKNOWN);
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: NaN })).reasonCode, R.PROFILE_REGIME_UNKNOWN);
  assert.equal(planSwingBtcProfile(baseInput({ dailyStrengthD1: undefined })).reasonCode, R.PROFILE_REGIME_UNKNOWN);
  assert.equal(planSwingBtcProfile(baseInput({ dailyWarmup: true })).reasonCode, R.PROFILE_WARMUP);
  assert.equal(planSwingBtcProfile(baseInput({ dailyStale: true })).reasonCode, R.PROFILE_STALE_DATA);
});

test("weekly ADX 25 boundary and closed weekly data / warmup checks", () => {
  assert.equal(planSwingBtcProfile(baseInput({ weeklyAdx: 25 })).status, "READY");
  const low = planSwingBtcProfile(baseInput({ weeklyAdx: 24.999 }));
  assert.equal(low.status, "REJECTED");
  assert.equal(low.reasonCode, R.PROFILE_WEEKLY_ADX_LOW);

  assert.equal(planSwingBtcProfile(baseInput({ weeklyClosed: false })).reasonCode, R.PROFILE_STALE_DATA);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyForming: true })).reasonCode, R.PROFILE_STALE_DATA);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyClosed: false, weeklyAdx: 30 })).reasonCode, R.PROFILE_STALE_DATA);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyBars: 49 })).reasonCode, R.PROFILE_WARMUP);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyBars: 50 })).status, "READY");
  assert.equal(planSwingBtcProfile(baseInput({ weeklyEma50: null })).reasonCode, R.PROFILE_WARMUP);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyAdx: null })).reasonCode, R.PROFILE_WARMUP);
  assert.equal(planSwingBtcProfile(baseInput({ weeklyWarmup: true })).reasonCode, R.PROFILE_WARMUP);
  assert.equal(planSwingBtcProfile(baseInput({ stale: true })).reasonCode, R.PROFILE_STALE_DATA);
  assert.equal(planSwingBtcProfile(baseInput({ signalClosed: false })).reasonCode, R.PROFILE_STALE_DATA);
  assert.equal(planSwingBtcProfile(baseInput({ signalForming: true })).reasonCode, R.PROFILE_STALE_DATA);
});

test("weekly direction: EMA9>EMA21>EMA50 & close>EMA21 (long) / reverse (short)", () => {
  assert.equal(classifyWeeklyBtcDirection(LONG_WEEKLY), "LONG");
  assert.equal(classifyWeeklyBtcDirection(SHORT_WEEKLY), "SHORT");
  assert.equal(classifyWeeklyBtcDirection({ ...LONG_WEEKLY, weeklyClose: 99000 }), null);
  assert.equal(classifyWeeklyBtcDirection({ ...LONG_WEEKLY, weeklyEma9: 99000 }), null);

  const mismatch = planSwingBtcProfile(baseInput({ ...SHORT_WEEKLY }));
  assert.equal(mismatch.status, "REJECTED");
  assert.equal(mismatch.reasonCode, R.PROFILE_WEEKLY_TREND_MISMATCH);

  const shortMismatch = planSwingBtcProfile(baseInput({ side: "SHORT", ...LONG_WEEKLY }));
  assert.equal(shortMismatch.reasonCode, R.PROFILE_WEEKLY_TREND_MISMATCH);
});

test("risk fractions: 0.0035 × 0.75 = 0.002625 applied once (no double scaling)", () => {
  const risk = computeSwingBtcEffectiveRiskFraction("BTC_SWING_TP5_TRANSITION_V1", {
    baseRiskFraction: 0.0035,
  });
  assert.equal(risk.baseRiskFraction, 0.0035);
  assert.equal(risk.transitionMultiplier, 0.75);
  assert.equal(risk.effectiveRiskFraction, 0.002625);
  assert.equal(risk.multiplierMode, "once");

  // Planner computes effective once when not supplied
  const computed = planSwingBtcProfile(baseInput({ equity: 1000, effectiveRiskFraction: undefined }));
  assert.equal(computed.status, "READY");
  assert.equal(computed.baseRiskFraction, 0.0035);
  assert.equal(computed.effectiveRiskFraction, 0.002625);
  assert.ok(Math.abs(computed.riskBudget - 2.625) < 1e-12);

  // Precomputed effective from caller is used as-is (no second ×0.75)
  const provided = planSwingBtcProfile(baseInput({
    equity: 1000,
    baseRiskFraction: 0.0035,
    effectiveRiskFraction: 0.002625,
  }));
  assert.equal(provided.status, "READY");
  assert.equal(provided.effectiveRiskFraction, 0.002625);
  assert.ok(Math.abs(provided.riskBudget - 2.625) < 1e-12);

  // Explicit absolute Swing override is respected as the base before one multiplier
  const overrideRisk = computeSwingBtcEffectiveRiskFraction("BTC_SWING_TP5_TRANSITION_V1", {
    baseRiskFraction: 0.004,
  });
  assert.equal(overrideRisk.baseRiskFraction, 0.004);
  assert.equal(overrideRisk.effectiveRiskFraction, 0.003);
});

test("symbol/trade-type/strategy rejections + canonical symbol allowlist", () => {
  assert.equal(canonicalizeSwingBtcSymbol("BTC/USDT:USDT"), "BTCUSDT");
  assert.equal(canonicalizeSwingBtcSymbol("btc/usdt"), "BTCUSDT");
  assert.equal(canonicalizeSwingBtcSymbol("BTC/USD"), "BTCUSD");
  assert.equal(canonicalizeSwingBtcSymbol("BTCUSD"), "BTCUSD");
  assert.equal(planSwingBtcProfile(baseInput({ symbol: "BTC/USD" })).status, "READY");
  assert.equal(planSwingBtcProfile(baseInput({ symbol: "BTCUSDT" })).status, "READY");

  for (const symbol of ["ETHUSDT", "ETH/USDT", "BTCUSDC", "", null]) {
    const res = planSwingBtcProfile(baseInput({ symbol }));
    assert.equal(res.status, "REJECTED");
    assert.equal(res.reasonCode, R.PROFILE_SYMBOL_UNSUPPORTED);
  }

  assert.equal(planSwingBtcProfile(baseInput({ tradeType: "Intraday" })).reasonCode, R.PROFILE_TRADE_TYPE_CONFLICT);
  assert.equal(planSwingBtcProfile(baseInput({ tradeType: "Scalping" })).reasonCode, R.PROFILE_TRADE_TYPE_CONFLICT);
  assert.equal(
    planSwingBtcProfile(baseInput({ activeTypes: ["Swing", "Intraday"] })).reasonCode,
    R.PROFILE_TRADE_TYPE_CONFLICT,
  );
  assert.equal(
    planSwingBtcProfile(baseInput({ strategyKey: "MEAN_REVERSION" })).reasonCode,
    R.PROFILE_TRADE_TYPE_CONFLICT,
  );
  assert.equal(
    planSwingBtcProfile(baseInput({ strategyKey: "SMART_MONEY_CONCEPTS" })).reasonCode,
    R.PROFILE_TRADE_TYPE_CONFLICT,
  );
  assert.equal(
    planSwingBtcProfile(baseInput({ positionAlreadyOpen: true })).reasonCode,
    R.PROFILE_POSITION_ALREADY_OPEN,
  );
  assert.equal(
    planSwingBtcProfile(baseInput({ openPositions: 1 })).reasonCode,
    R.PROFILE_POSITION_ALREADY_OPEN,
  );
});

test("invalid inputs: ATR 0/NaN/negative, entry invalid, volume zero, volatility gate helper", () => {
  for (const atr4h of [0, -100, NaN, "abc", null, undefined]) {
    const res = planSwingBtcProfile(baseInput({ atr4h }));
    assert.equal(res.status, "REJECTED");
    assert.equal(res.reasonCode, R.PROFILE_INVALID_ATR);
  }
  for (const entryPrice of [0, -1, NaN, null, undefined]) {
    const res = planSwingBtcProfile(baseInput({ entryPrice }));
    assert.equal(res.status, "REJECTED");
    assert.equal(res.reasonCode, R.PROFILE_INVALID_LEVELS);
  }
  assert.equal(planSwingBtcProfile(baseInput({ side: "SIDEWAYS" })).reasonCode, R.PROFILE_INVALID_LEVELS);
  assert.equal(planSwingBtcProfile(baseInput({ signalClose: -5 })).reasonCode, R.PROFILE_INVALID_LEVELS);

  assert.equal(planSwingBtcProfile(baseInput({ volume: 0, volumeSMA: 100 })).reasonCode, R.PROFILE_VOLUME_LOW);
  assert.equal(planSwingBtcProfile(baseInput({ volume: 50, volumeSMA: 100 })).reasonCode, R.PROFILE_VOLUME_LOW);
  assert.equal(planSwingBtcProfile(baseInput({ volumeRatio: 0 })).reasonCode, R.PROFILE_VOLUME_LOW);
  assert.equal(planSwingBtcProfile(baseInput({ volume: 120, volumeSMA: 100 })).status, "READY");

  const profile = getSwingBtcProfile("BTC_SWING_TP5_TRANSITION_V1");
  assert.equal(checkAtrVolatilityGate(profile, 500, 100000), R.PROFILE_VOLATILITY_LOW);
  assert.equal(checkAtrVolatilityGate(profile, 800, 100000), null);
  assert.equal(checkAtrVolatilityGate(profile, 0, 100000), R.PROFILE_INVALID_ATR);
  // Planner enforces the gate only when explicitly requested (keeps clamp math testable)
  assert.equal(
    planSwingBtcProfile(baseInput({ atr4h: 500, enforceAtrMinPct: true })).reasonCode,
    R.PROFILE_VOLATILITY_LOW,
  );
});

test("tick quantization: raw + rounded levels, recomputed RR/risk, invalid rounding reject", () => {
  assert.equal(quantizePriceToTick(97497.5, 10, "nearest"), 97500);
  assert.equal(quantizePriceToTick(105000, 0.1, "nearest"), 105000);
  const contract = normalizeContractRules({ tickSize: 10, stepSize: 0.01, minQty: 0.001 });
  assert.equal(contract.tickSize, 10);
  assert.equal(contract.stepSize, 0.01);

  const res = planSwingBtcProfile(baseInput({ atr4h: 1001, contract }));
  assert.equal(res.status, "READY");
  assert.equal(res.rawStopDistance, 2502.5);
  assert.equal(res.rawStopLoss, 97497.5);
  assert.equal(res.rawPlannedRR, 5000 / 2502.5);
  assert.equal(res.initialStopLoss, 97500);
  assert.equal(res.initialTakeProfit, 105000);
  assert.equal(res.stopDistance, 2500);
  assert.equal(res.plannedRR, 2);

  const shortRes = planSwingBtcProfile(baseInput({
    side: "SHORT",
    ...SHORT_WEEKLY,
    atr4h: 1001,
    contract,
  }));
  assert.equal(shortRes.rawStopLoss, 102502.5);
  assert.equal(shortRes.initialStopLoss, 102500);
  assert.equal(shortRes.initialTakeProfit, 95000);
  assert.equal(shortRes.stopDistance, 2500);
  assert.equal(shortRes.plannedRR, 2);

  // A huge tick size rounds SL onto entry -> invalid levels rejected.
  const invalid = planSwingBtcProfile(baseInput({
    contract: { tickSize: 100000, stepSize: 0.001, minQty: 0.001 },
  }));
  assert.equal(invalid.status, "REJECTED");
  assert.equal(invalid.reasonCode, R.PROFILE_INVALID_LEVELS);
});

test("quantity floor, below-minimum-size, minQty-over-risk and minNotional rejections", () => {
  assert.equal(floorToStep(0.105, 0.01), 0.1);
  assert.equal(floorToStep(0.109999, 0.01), 0.1);

  // equity 100000 → budget 262.5, stop 2500 → raw 0.105 BTC
  const floored = planSwingBtcProfile(baseInput({
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.001 },
  }));
  assert.equal(floored.status, "READY");
  assert.equal(floored.quantityByPriceRisk, 0.105);
  assert.equal(floored.quantity, 0.1);
  assert.equal(floored.riskAfterRounding, 250);
  assert.ok(floored.riskAfterRounding <= floored.riskBudget);
  // Floor only — never silently rounded up to 0.11 or bumped to minQty.
  assert.notEqual(floored.quantity, 0.11);

  // Quantity floors to 0 → below minimum size
  const zeroQty = planSwingBtcProfile(baseInput({
    equity: 1000,
    contract: { tickSize: 0.1, stepSize: 0.001, minQty: 0.001 },
  }));
  // riskBudget 2.625 / 2500 = 0.00105 → floor 0.001 (accepted)
  assert.equal(zeroQty.status, "READY");
  assert.equal(zeroQty.quantity, 0.001);
  assert.equal(zeroQty.riskAfterRounding, 2.5);

  const zeroByStep = planSwingBtcProfile(baseInput({
    equity: 1000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.001 },
  }));
  assert.equal(zeroByStep.status, "REJECTED");
  assert.equal(zeroByStep.reasonCode, R.PROFILE_BELOW_MINIMUM_SIZE);

  // floor 0.1 < minQty 0.102, but minQty risk 255 <= budget 262.5 → below minimum
  const belowMin = planSwingBtcProfile(baseInput({
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.102 },
  }));
  assert.equal(belowMin.status, "REJECTED");
  assert.equal(belowMin.reasonCode, R.PROFILE_BELOW_MINIMUM_SIZE);

  // minQty 0.2 would risk 500 > budget 262.5 → risk limit (no silent MIN_LOT bump)
  const minQtyOverRisk = planSwingBtcProfile(baseInput({
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.2 },
  }));
  assert.equal(minQtyOverRisk.status, "REJECTED");
  assert.equal(minQtyOverRisk.reasonCode, R.PROFILE_RISK_LIMIT);

  // minNotional 50 with qty 0.1 @ 100k = 10k notional passes; minNotional 2,000,000 needs 20 BTC > risk
  const notionalOverRisk = planSwingBtcProfile(baseInput({
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.001, minNotional: 2000000 },
  }));
  assert.equal(notionalOverRisk.status, "REJECTED");
  assert.equal(notionalOverRisk.reasonCode, R.PROFILE_RISK_LIMIT);

  const notionalBelowMin = planSwingBtcProfile(baseInput({
    equity: 100000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.001, minNotional: 12000 },
  }));
  // qty 0.1 → notional 10,000 < 12,000; minNotional qty 0.12 risk 300 > 262.5? 0.12*2500=300 > 262.5 → RISK_LIMIT
  assert.equal(notionalBelowMin.reasonCode, R.PROFILE_RISK_LIMIT);

  // larger budget so minNotional top-up stays inside risk → BELOW_MINIMUM_SIZE
  const notionalBelowMin2 = planSwingBtcProfile(baseInput({
    equity: 200000,
    contract: { tickSize: 0.1, stepSize: 0.01, minQty: 0.001, minNotional: 12000 },
  }));
  // equity 200k budget 525, qtyRaw 0.21 floor 0.21 → notional 21k >= 12k actually passes
  assert.equal(notionalBelowMin2.status, "READY");

  assert.equal(
    planSwingBtcProfile(baseInput({ equity: 0 })).reasonCode,
    R.PROFILE_RISK_LIMIT,
  );
  assert.equal(
    planSwingBtcProfile(baseInput({ effectiveRiskFraction: 0 })).reasonCode,
    R.PROFILE_RISK_LIMIT,
  );
});

test("fee edge gate: fees/slippage can reject PROFILE_FEE_EDGE", () => {
  const cheap = planSwingBtcProfile(baseInput({
    perSideFee: 0.0004,
    perSideSlippage: 0.0005,
    minEdgeFeeMultiple: 5,
  }));
  assert.equal(cheap.status, "READY");
  // 0.04% + 0.05% per side → roundtrip 0.18% × 5 = 0.9% <= TP 5%
  assert.ok(cheap.expectedFees > 0);
  assert.ok(cheap.netExpectedRR < cheap.plannedRR);
  assert.ok(cheap.netExpectedRR > 1.5);

  const thin = planSwingBtcProfile(baseInput({
    perSideFee: 0.006,
    perSideSlippage: 0.001,
    minEdgeFeeMultiple: 5,
  }));
  // roundtrip cost 1.4% × 5 = 7% > 5% target → reject
  assert.equal(thin.status, "REJECTED");
  assert.equal(thin.reasonCode, R.PROFILE_FEE_EDGE);

  const defaultMultipleThin = planSwingBtcProfile(baseInput({ perSideFee: 0.03 }));
  assert.equal(defaultMultipleThin.status, "REJECTED");
  assert.equal(defaultMultipleThin.reasonCode, R.PROFILE_FEE_EDGE);

  // Explicit minEdgeFeeMultiple=0 (audit manifest) disables the fee gate
  const disabled = planSwingBtcProfile(baseInput({
    perSideFee: 0.03,
    minEdgeFeeMultiple: 0,
  }));
  assert.equal(disabled.status, "READY");
  assert.equal(disabled.minEdgeFeeMultiple, 0);
});

test("preflight helper mirrors weekly/regime/volatility checks", () => {
  const profile = getSwingBtcProfile("BTC_SWING_TP5_TRANSITION_V1");
  const ok = {
    atr4h: 1000,
    entryPrice: 100000,
    weeklyClosed: true,
    ...LONG_WEEKLY,
    dailyStrengthD1: 0.65,
  };
  assert.equal(preflightSwingBtcProfile(profile, ok), null);
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, weeklyClosed: false }),
    R.PROFILE_STALE_DATA,
  );
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, weeklyAdx: 24 }),
    R.PROFILE_WEEKLY_ADX_LOW,
  );
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, ...SHORT_WEEKLY }),
    null,
  );
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, weeklyClose: 99000 }),
    R.PROFILE_WEEKLY_TREND_MISMATCH,
  );
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, dailyStrengthD1: 0.8 }),
    R.PROFILE_REGIME_NOT_TRANSITION,
  );
  assert.equal(
    preflightSwingBtcProfile(profile, { ...ok, atr4h: 500 }),
    R.PROFILE_VOLATILITY_LOW,
  );
});

test("deterministic manifest + config hash snapshot for trade export", () => {
  const config = {
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    tpMode: "fixed",
    pairSlMultiplier: 1,
    minEdgeFeeMultiple: 0,
    typeOverrides: { Swing: { riskPerTrade: 0.0035, adxMinStrength: 25 } },
  };
  const a = buildSwingBtcReplayManifest({
    profileId: "BTC_SWING_TP5_TRANSITION_V1",
    backendVersion: "test",
    candlesHash: "abc",
    symbol: "BTC/USDT:USDT",
    config,
  });
  const b = buildSwingBtcReplayManifest({
    profileId: "BTC_SWING_TP5_TRANSITION_V1",
    backendVersion: "test",
    candlesHash: "abc",
    symbol: "BTCUSDT",
    config,
  });
  assert.equal(a.symbol, "BTCUSDT");
  assert.equal(a.configHash, b.configHash);
  assert.equal(a.configHash.length, 64);
  assert.equal(a.profileVersion, 1);
  assert.equal(a.profileStatus, "RESEARCH_ONLY");
  assert.equal(a.featureFlags.BTC_SWING_PROFILE_ENABLED, false);
  assert.equal(a.managementMode, "full_sl_tp");
  assert.equal(a.profileParams.baseRiskFraction, 0.0035);
  assert.equal(computeSwingBtcConfigHash({ b: 1, a: 2 }), computeSwingBtcConfigHash({ a: 2, b: 1 }));
  assert.notEqual(
    a.configHash,
    buildSwingBtcReplayManifest({
      profileId: "BTC_SWING_TP5_TRANSITION_V1",
      config: { ...config, minEdgeFeeMultiple: 5 },
      symbol: "BTCUSDT",
    }).configHash,
  );
});
