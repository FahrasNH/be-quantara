"use strict";

// R3-A is an experimental backtest profile. Keep it isolated from the live
// BREAKOUT_RETEST race until forward paper results validate the assumptions.
module.exports = Object.freeze({
  name: "BREAKOUT_RETEST",
  label: "Breakout Storm",
  profileId: "BS-R3-A",
  description: "BTCUSDT · daily breakout + volume confirmation · adaptive ATR stop · long spot and conditional bear short.",
  riskPerPosition: 0.03,
  maxNotional: 0.50,
  volumeRatioMin: 1.20,
  atrPeriod: 14,
  breakoutLookback: 20,
  exitLookback: 10,
  regimeLookback: 200,
  ratioLookback: 90,
  probeTimeoutDays: 5,
  atrBaseMultiple: 2,
  atrMinMultiple: 1.5,
  atrMaxMultiple: 3,
  spotFee: 0.001,
  perpFee: 0.0004,
  fundingRiskBuffer: 0.0009,
  entrySlippage: 0.0002,
  exitSlippage: 0.0005,
});
