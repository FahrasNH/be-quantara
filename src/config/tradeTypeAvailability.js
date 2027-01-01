"use strict";

/**
 * Temporary strategy-leg availability gates.
 *
 * liveTradeTypeGate.js answers whether a leg may place real-money orders.
 * This module answers whether a strategy leg should exist in any runtime
 * surface, including backtest and dry-run.
 */

const TRADE_TYPE_ALIASES = Object.freeze({
  A: "Scalping",
  B: "Intraday",
  C: "Swing",
  SCALP: "Scalping",
  SCALPING: "Scalping",
  INTRADAY: "Intraday",
  SWING: "Swing",
});

// Keep the natural risk budget stable when a leg is shelved. A disabled leg
// must disappear from execution/data fetching, but it must not silently donate
// its risk share to the remaining legs.
const NATURAL_TRADE_TYPE_ORDER = Object.freeze(["Scalping", "Intraday", "Swing"]);

function normalizeTradeType(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  return TRADE_TYPE_ALIASES[raw.toUpperCase()] || null;
}

/** Resolve the leg from explicit type fields or the runtime timeframe. */
function resolveTradeType(config = {}) {
  const candidates = [
    config.tradeType,
    config.tradeTypeName,
    config.type,
    ...(Array.isArray(config.activeComponents) ? config.activeComponents : []),
    ...(Array.isArray(config.enabledComponents) ? config.enabledComponents : []),
  ];
  for (const candidate of candidates) {
    const normalized = normalizeTradeType(candidate);
    if (normalized) return normalized;
  }

  const timeframe = String(
    config.entryTf || config.interval || config.entryTimeframe || "",
  ).trim().toLowerCase();
  if (["1m", "3m", "5m"].includes(timeframe)) return "Scalping";
  if (["15m", "30m", "1h", "2h"].includes(timeframe)) return "Intraday";
  if (["4h", "6h", "8h", "12h", "1d", "3d", "1w"].includes(timeframe)) return "Swing";
  return null;
}

function resolveNaturalRiskTypeOrder(strategyKey, requestedOrder) {
  if (Array.isArray(requestedOrder) && requestedOrder.length) return [...requestedOrder];
  return [...NATURAL_TRADE_TYPE_ORDER];
}

module.exports = {
  NATURAL_TRADE_TYPE_ORDER,
  normalizeTradeType,
  resolveTradeType,
  resolveNaturalRiskTypeOrder,
};
