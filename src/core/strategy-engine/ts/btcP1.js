"use strict";

// BTC collateral throughout. The exchange adapters expect base-asset units,
// so integer USD contracts must stay inside the offline simulator.
const { getSwingBtcProfile, computeSwingBtcEffectiveRiskFraction } = require("./swingBtcProfiles");
const { swingStopDistance } = require("./swingBtcPlanner");
const { TREND_STRENGTH_THRESHOLD_STRONG } = require("../../signal-engine/dailyRegimeGate");

const INTRADAY = Object.freeze({
  profileId: "BTC_INTRADAY_SL5_TP10_V1", adxMin: 35, risk: 0.0035, pullback: 0.5,
  stop: 0.05, target: 0.10, ttl: 12, atrMinPct: 0.4,
});
const P1 = getSwingBtcProfile("BTC_SWING_TP8_TRANSITION_V1");
const CONTROL = getSwingBtcProfile("BTC_SWING_TP5_TRANSITION_V1");
const USD_PER_CONTRACT = 100;
const M15 = 900000;
const COSTS = Object.freeze({
  base: Object.freeze({ maker: 0.0002, taker: 0.0004, slip: 0.0005, funding8h: 0, penetration: 0, swingSlip: 0 }),
  stress: Object.freeze({ maker: 0.0003, taker: 0.0006, slip: 0.00075, funding8h: 0.0001, penetration: 0.0001, swingSlip: 0.0002 }),
});

function positive(price) {
  return Number.isFinite(price) && price > 0;
}

function grossBtc(plan, price, contractUsd = USD_PER_CONTRACT) {
  if (!positive(price)) throw new RangeError("Invalid BTC mark");
  if (!positive(contractUsd)) throw new RangeError("Invalid contract denomination");
  return plan.sign * contractUsd * (1 / plan.entry - 1 / price);
}

function settlePerContract(plan, quote, reason, costs, contractUsd = USD_PER_CONTRACT) {
  if (!positive(contractUsd)) throw new RangeError("Invalid contract denomination");
  const makerExit = reason === "TP" && plan.limit;
  const price = makerExit ? quote : quote * (1 - plan.sign * costs.slip);
  const gross = grossBtc(plan, price, contractUsd);
  const fee = contractUsd * ((plan.limit ? costs.maker : costs.taker) / plan.entry +
    (makerExit ? costs.maker : costs.taker) / price);
  return { price, gross, fee, net: gross - fee };
}

function riskBtcPerContract(plan, contractUsd = USD_PER_CONTRACT) {
  if (!positive(contractUsd) || !positive(plan?.entry) || !positive(plan?.stop)) {
    return 0;
  }
  return contractUsd * Math.abs(1 / plan.entry - 1 / plan.stop);
}

function planP1(signal, swing = P1, actualEntry) {
  const { side, leg, close, atr, adx, strength, volumeRatio } = signal;
  if (!["Intraday", "Swing"].includes(leg) || !["LONG", "SHORT"].includes(side) ||
      ![close, atr, adx, strength, volumeRatio].every(positive)) return null;
  const limit = leg === "Intraday";
  const eligible = limit
    ? strength >= TREND_STRENGTH_THRESHOLD_STRONG && adx >= INTRADAY.adxMin
    : strength >= swing.regimeMinStrength && strength < swing.regimeMaxStrengthExclusive && adx >= swing.weeklyAdxMin;
  if (!eligible || volumeRatio < swing.minVolRatio ||
      atr / close * 100 < (limit ? INTRADAY.atrMinPct : swing.atrMinPct)) return null;

  const sign = side === "LONG" ? 1 : -1;
  const entry = limit ? close - sign * INTRADAY.pullback * atr : (actualEntry ?? close);
  const gap = limit ? INTRADAY.stop * entry : swingStopDistance(swing, entry, atr);
  const stop = entry - sign * gap;
  const target = entry * (1 + sign * (limit ? INTRADAY.target : swing.takeProfitPct));
  if (![entry, stop, target].every(positive) || (entry - stop) * sign <= 0 || (target - entry) * sign <= 0) return null;

  const riskFraction = limit ? INTRADAY.risk : computeSwingBtcEffectiveRiskFraction(swing).effectiveRiskFraction;
  const riskBtc = USD_PER_CONTRACT * Math.abs(1 / entry - 1 / stop);
  if (!positive(riskBtc)) return null;
  return {
    profileId: limit ? INTRADAY.profileId : swing.profileId,
    side, leg, sign, entry, stop, target, limit, riskFraction, riskBtc,
    plannedRR: Math.abs(target - entry) / gap,
  };
}

function contractsForBalance(balance, plan, contractUsd = USD_PER_CONTRACT) {
  const riskBtc = riskBtcPerContract(plan, contractUsd);
  if (!positive(balance) || !positive(riskBtc) || !positive(plan.riskFraction) || plan.riskFraction >= 1) return 0;
  const budget = balance * plan.riskFraction;
  const n = Math.floor(budget / riskBtc);
  if (!Number.isSafeInteger(n)) return 0;
  return n * riskBtc > budget ? Math.max(0, n - 1) : n;
}

// Evaluate the two possible exits before seeing the next bar. Funding depends
// on holding time and belongs to realized PnL, never to the model inputs.
function shadowDecision(plan, pWin, costs = COSTS.base, contractUsd = USD_PER_CONTRACT) {
  const riskBtc = riskBtcPerContract(plan, contractUsd);
  const winR = settlePerContract(plan, plan.target, "TP", costs, contractUsd).net / riskBtc;
  const lossR = -settlePerContract(plan, plan.stop, "SL", costs, contractUsd).net / riskBtc;
  const breakEven = lossR / (winR + lossR);
  const scored = Number.isFinite(pWin) && pWin >= 0 && pWin <= 1;
  const evR = scored ? pWin * winR - (1 - pWin) * lossR : null;
  return {
    mode: "shadow", pWin: scored ? pWin : null, winR, lossR, breakEven, evR,
    wouldSkip: scored && pWin < breakEven,
  };
}

module.exports = {
  INTRADAY, P1, CONTROL, USD_PER_CONTRACT, COSTS, M15,
  planP1, contractsForBalance, riskBtcPerContract, grossBtc, settlePerContract, shadowDecision,
};
