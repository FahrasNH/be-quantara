"use strict";

const {
  KEY,
  LABEL,
  PROFILE,
  PROFILE_ID,
  simulate,
} = require("../ts/adaptiveFusionBosDisplacement");

// PaperPortfolio checks new entries against account limits by numeric entryTime.
// Keep the backtest report's ISO timestamps out of the paper trade store.
function paperOrder(order) {
  return {
    sign: order.side === "LONG" ? 1 : -1,
    entryTime: typeof order.openTime === "number" ? order.openTime : Date.parse(order.openTime),
    entry: order.entry, stop: order.stop ?? order.sl, qty: order.qty ?? order.size, atr: order.atr,
  };
}

class AdaptiveFusionBosDisplacementStrategy {
  constructor() {
    this.config = Object.freeze({
      name: KEY,
      label: "Adaptive Fusion",
      description: "BTCUSDT: bias harian, BOS + displacement 4 jam, eksekusi 1 jam, stop ATR/struktur adaptif.",
      version: PROFILE_ID,
      profileId: PROFILE_ID,
      enabled: true,
      dryRunOnly: true,
      fixedProfile: true,
      ...PROFILE,
    });
  }

  getRiskConfig() {
    return { riskPerPosition: PROFILE.risk, maxNotional: PROFILE.maxNotional, maxPositions: 1 };
  }

  getTimeframeConfig() {
    return { execution: "1h", signal: "4h", trend: "1d" };
  }

  runPortfolio(inputs, options = {}) {
    if (!options.paper) {
      throw new Error("Adaptive Fusion Foundry hanya tersedia melalui Backtest atau Dry Run.");
    }
    const result = simulate({
      ...inputs,
      from: options.from,
      until: options.until,
      capital: options.capital,
      enableFees: true,
      enableSlippage: true,
      resume: options.resume,
      paper: true,
      allowEntry: options.allowEntry !== false,
      marginModel: options.marginModel || "linear",
    });
    return {
      checkpoint: result.checkpoint,
      balance: result.balance,
      open: result.open && paperOrder(result.open),
      trades: result.trades.map(trade => ({
        ...paperOrder(trade), closedAt: Date.parse(trade.closeTime), exit: trade.exit,
        reason: trade.reason, fee: trade.fee, funding: trade.funding,
        gross: trade.grossPnl, pnl: trade.pnl,
      })),
    };
  }

  detectSignal() {
    throw new Error(`${LABEL} memerlukan data 1d/4h/1h melalui portfolio Backtest atau Dry Run.`);
  }
}

module.exports = AdaptiveFusionBosDisplacementStrategy;
