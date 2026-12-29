"use strict";

// The same signal snapshot is consumed by the walk-forward CSV importer and
// the BTC research runner. No exit prices, realized RR or labels are inputs.
function trendFollowingFeatures({ entryPrice, atr, adxValue, rsi, plannedRR, volumeRatio, side, dailyRegime }) {
  const supplied = { entryPrice, atr, adxValue, rsi, plannedRR, volumeRatio };
  const missing = Object.keys(supplied).filter(k => {
    const x = supplied[k];
    if (!Number.isFinite(x)) return true;
    return k === "adxValue" || k === "rsi" ? x < 0 || x > 100 : x <= 0;
  });
  const clean = { ...supplied };
  for (const k of missing) clean[k] = null;
  const regime = dailyRegime === "STRONG_TREND" ? (side === "LONG" ? "trend_up" : "trend_down") : "other";
  return {
    ...clean, missing, regime,
    atrPct: clean.entryPrice && clean.atr ? +(clean.atr / clean.entryPrice * 100).toFixed(4) : null,
  };
}

module.exports = { trendFollowingFeatures };
