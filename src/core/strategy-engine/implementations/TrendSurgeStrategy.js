"use strict";

const { PROFILE, runTrendSurge } = require("../ts/trendSurge");

class TrendSurgeStrategy {
  constructor() {
    this.config = Object.freeze({ ...PROFILE, version: PROFILE.profileId, enabled: true, dryRunOnly: true });
  }

  getRiskConfig() {
    const { risk, maxNotional, spotWeight } = PROFILE;
    return { risk, maxNotional, spotWeight, maxPositions: 1 };
  }

  getTimeframeConfig() {
    return { execution: "5m", intraday: "15m", swing: "4h", spot: "1d", trend: "1w" };
  }

  runPortfolio(inputs, options) {
    return runTrendSurge(inputs, options);
  }

  // A single exchange signal lacks the joint book, pending orders and equity peak.
  detectSignal() {
    throw new Error("Trend Surge memerlukan simulasi portofolio P4-55 melalui Dry Run atau Backtest.");
  }
}

module.exports = TrendSurgeStrategy;
