"use strict";

const { PROFILE, simulateBreakoutStorm } = require("../ts/breakoutStorm");

class BreakoutStormStrategy {
  constructor() {
    this.config = Object.freeze({ ...PROFILE, version: PROFILE.profileId, enabled: true, dryRunOnly: true });
  }

  getRiskConfig() {
    const { riskPerPosition, maxNotional } = PROFILE;
    return { riskPerPosition, maxNotional, maxPositions: 1 };
  }

  getTimeframeConfig() {
    return { execution: "1h", signal: "1d" };
  }

  runPortfolio(inputs, options) {
    return simulateBreakoutStorm(inputs, {
      ...(options || {}),
      marginModel: options?.marginModel || "linear",
    });
  }

  // A single exchange signal lacks the joint book, pending orders and equity peak.
  detectSignal() {
    throw new Error("Breakout Storm memerlukan simulasi portofolio R3-A melalui Dry Run atau Backtest.");
  }
}

module.exports = BreakoutStormStrategy;
