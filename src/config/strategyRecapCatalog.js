/**
 * Trading Strategy Recap.pdf — SSOT for Konsep, Indicators, PDF trade types.
 * Keep in sync with fe-bot-trading/src/constants/strategyRecapCatalog.js
 *
 * `recapStatus`: implemented | partial | future | backtest-only
 * `runtimeTradeTypes`: what STRATEGY_SUPPORTED_TYPES actually allows (may drift from PDF — see recapNotes).
 */

const LIVE_RECAP_KEYS = [
  "SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS",
  "TREND_SURGE",
  "MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE",
  "BREAKOUT_STORM",
];

const STRATEGY_RECAP_CATALOG = {
  SMART_MONEY_CONCEPTS: {
    pdfName: "Smart Money Concepts — SMC",
    concept:
      "Liquidity sweeps, BOS/CHoCH, displacement, order blocks, fair value gaps, premium/discount.",
    indicators: "Market structure, swing H/L, session H/L, volume, OI (partial), CVD (partial).",
    pdfTradeType: "Scalping, Intraday, Swing",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "partial",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  WYCKOFF: {
    pdfName: "Wyckoff Method",
    concept:
      "Accumulation, markup, distribution, markdown; spring and upthrust detection in trading ranges.",
    indicators: "Price, volume, range width, effort vs result (volume confirmation).",
    pdfTradeType: "Intraday, Swing",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "partial",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  VOLUME_SPREAD_ANALYSIS: {
    pdfName: "Volume Spread Analysis — VSA",
    concept: "Volume relative to spread and close — effort vs result conviction.",
    indicators: "Volume, candle spread, relative volume ratio.",
    pdfTradeType: "Intraday, Swing",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "partial",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  TREND_SURGE: {
    pdfName: "Trend Surge",
    concept: "BTCUSDT Spot, Intraday dan Swing berbagi satu saldo dan satu posisi.",
    indicators: "EMA 20/100 harian, ATR 14, breakout 55 hari, Donchian, ADX dan volume.",
    pdfTradeType: "Intraday, Swing",
    runtimeTradeTypes: ["Intraday", "Swing"],
    recapStatus: "dry-run-only",
    recapNotes: "P4-55 · Simulasi BTCUSDT. Posisi long di spot dan short di perpetual linear.",
  },
  MEAN_REVERSION: {
    pdfName: "Mean Reversion",
    concept: "Price tends to revert toward mean / fair value after extension.",
    indicators: "VWAP, Bollinger Bands, RSI, z-score (entry-TF).",
    pdfTradeType: "Scalping, Intraday",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "implemented",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  SUPPLY_AND_DEMAND: {
    pdfName: "Supply and Demand",
    concept: "Buyer/seller imbalance zones — demand/supply retest after displacement.",
    indicators: "OB/FVG-style zones, rejection wicks, volume (base-rally schematic partial).",
    pdfTradeType: "Intraday, Swing",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "partial",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  STATISTICAL_ARBITRAGE: {
    pdfName: "Statistical Arbitrage",
    concept:
      "PDF: cross-asset statistical mean reversion. v1: single-symbol z-score vs rolling mean (+ optional BTC residual).",
    indicators:
      "v1: z-score, rolling mean, optional benchmark residual — not full cointegration/correlation/spread pairs.",
    pdfTradeType: "Algo, Intraday, Swing",
    runtimeTradeTypes: ["Scalping", "Intraday", "Swing"],
    recapStatus: "partial",
    recapNotes:
      "Sprint 14 factory reset: all 3 trade types (Scalping 5m/1h, Intraday 15m/4h, Swing 4h/1w) exposed in Advance backtest. Unproven legs are backtest-only (not auto-live) until 5-window walk-forward passes.",
  },
  BREAKOUT_STORM: {
    pdfName: "Breakout Storm",
    concept: "End-of-day BTC range breakout with volume confirmation, adaptive ATR risk, spot longs, and short entries only on confirmed bear breakdowns.",
    indicators: "SMA 200, 20-day range, 10-day exit channel, relative volume, ATR 14 / prior 90-day ATR-percent median, and historical perpetual funding.",
    pdfTradeType: "Swing",
    runtimeTradeTypes: ["Swing"],
    recapStatus: "dry-run-only",
    recapNotes: "R3-A paper/backtest profile. App execution uses 1h candles; this is not a direct reproduction of the minute-resolution 10-year research run and is not enabled for live orders.",
  },

};

function getRecapEntry(key) {
  return STRATEGY_RECAP_CATALOG[key] || null;
}

function formatPdfTradeType(key) {
  const e = getRecapEntry(key);
  return e?.pdfTradeType || null;
}

module.exports = {
  LIVE_RECAP_KEYS,
  STRATEGY_RECAP_CATALOG,
  getRecapEntry,
  formatPdfTradeType,
};
