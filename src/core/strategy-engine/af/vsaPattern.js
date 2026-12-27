/**
 * VSA pattern primitives shared by the AF entry evaluator (vsaEntry.js) and
 * the intraday detector (vsaIntradayDetector.js).
 *
 * Lives in its own module so vsaIntradayDetector can call detectVSAPattern
 * without requiring vsaEntry (which itself requires the intraday detector).
 */

"use strict";

const DEFAULTS = {
  minBars: 20,
  volumeSmaPeriod: 20,
  atrPeriod: 14,
  wideSpreadMult: 1.3,
  narrowSpreadMult: 0.7,
  lowRelVol: 0.7,
  highRelVol: 1.5,
  mismatchSpreadMult: 0.5,
  swingRadius: 5,
  swingLeftLook: 5,
  swingScanBars: 50,
  mismatchConfidencePenalty: 0.25,
};

/**
 * Detect VSA patterns at lastIdx.
 */
function detectVSAPattern({ candle, relVol, spreadType, clv, swingType, config = {} }) {
  const cfg = { ...DEFAULTS, ...config };
  if (!candle || relVol == null) return null;

  const isUpBar = candle.close > candle.open;
  const isDownBar = candle.close < candle.open;

  // Stopping Volume near swing low → LONG (buyers absorb)
  if (
    spreadType.isWideSpread &&
    relVol >= cfg.highRelVol &&
    clv > 0.5 &&
    swingType === "low"
  ) {
    return {
      vote: "LONG",
      confidence: Math.min(1, relVol / 2),
      reason: "vsa_stopping_volume_low",
    };
  }

  // Stopping Volume near swing high → SHORT (sellers absorb)
  if (
    spreadType.isWideSpread &&
    relVol >= cfg.highRelVol &&
    clv < 0.5 &&
    swingType === "high"
  ) {
    return {
      vote: "SHORT",
      confidence: Math.min(1, relVol / 2),
      reason: "vsa_stopping_volume_high",
    };
  }

  // No-Demand near swing high → SHORT
  if (
    isUpBar &&
    spreadType.isNarrowSpread &&
    relVol < cfg.lowRelVol &&
    swingType === "high"
  ) {
    return {
      vote: "SHORT",
      confidence: Math.min(1, (cfg.lowRelVol - relVol) / cfg.lowRelVol + 0.4),
      reason: "vsa_no_demand",
    };
  }

  // No-Supply near swing low → LONG
  if (
    isDownBar &&
    spreadType.isNarrowSpread &&
    relVol < cfg.lowRelVol &&
    swingType === "low"
  ) {
    return {
      vote: "LONG",
      confidence: Math.min(1, (cfg.lowRelVol - relVol) / cfg.lowRelVol + 0.4),
      reason: "vsa_no_supply",
    };
  }

  return null;
}

module.exports = {
  DEFAULTS,
  detectVSAPattern,
};
