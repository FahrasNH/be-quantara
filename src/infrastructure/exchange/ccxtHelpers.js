/**
 * ccxtHelpers.js — shared CCXT futures primitives used by CcxtFuturesClient
 * (Binance/OKX) and BitgetClient.
 *
 * Keeps the non-trivial trading logic (price precision, TP/SL fallback ladder,
 * actual-fill lookup) in one tested place instead of copy-pasting it into every
 * exchange client.
 */

"use strict";

/**
 * Format a price to the market's tick-size precision. Falls back to the raw
 * number if markets aren't loaded — never forces a fixed 2-decimal count,
 * which would corrupt SL/TP for low-priced coins (e.g. XPL @ $0.094 → $0.09).
 */
function formatPriceToMarket(exchange, marketSymbol, price) {
  const n = parseFloat(price);
  if (!Number.isFinite(n)) return n;
  try {
    return parseFloat(exchange.priceToPrecision(marketSymbol, n));
  } catch {
    return n;
  }
}

/**
 * Place a TP/SL order through every CCXT-native approach in order:
 *   1. unified `market` + takeProfitPrice/stopLossPrice (+ reduceOnly)
 *   2. `takeProfitMarket` / `stopMarket` + triggerPrice
 *   3. `takeProfit` / `stop` + stopPrice
 *
 * Returns { success: true, method, orderId } on the first accepted approach,
 * otherwise { success: false, message } with all attempt errors joined.
 *
 * @param {object} exchange  - CCXT exchange instance
 * @param {object} p
 * @param {string} p.marketSymbol
 * @param {boolean} p.isTP
 * @param {"buy"|"sell"} p.closeSide
 * @param {number} p.size
 * @param {number} p.trigPrice
 * @param {(params: object) => object} [p.params] - extra-param decorator (OKX tdMode)
 */
async function placeTpslWithCcxt(exchange, {
  marketSymbol, isTP, closeSide, size, trigPrice, params = (p) => p,
}) {
  const errors = [];

  try {
    const priceKey = isTP ? "takeProfitPrice" : "stopLossPrice";
    const order = await exchange.createOrder(
      marketSymbol,
      "market",
      closeSide,
      size,
      undefined,
      params({ [priceKey]: trigPrice, reduceOnly: true })
    );
    return { success: true, method: "ccxtV2TPSL", orderId: order.id };
  } catch (e1) {
    errors.push(`ccxtV2TPSL: ${e1.message}`);
  }

  try {
    const order = await exchange.createOrder(
      marketSymbol,
      isTP ? "takeProfitMarket" : "stopMarket",
      closeSide,
      size,
      trigPrice,
      params({ triggerPrice: trigPrice, reduceOnly: true })
    );
    return { success: true, method: "ccxtStopMarket", orderId: order.id };
  } catch (e2) {
    errors.push(`ccxtStopMarket: ${e2.message}`);
  }

  try {
    const order = await exchange.createOrder(
      marketSymbol,
      isTP ? "takeProfit" : "stop",
      closeSide,
      size,
      trigPrice,
      params({ stopPrice: trigPrice, reduceOnly: true })
    );
    return { success: true, method: "ccxtStop", orderId: order.id };
  } catch (e3) {
    errors.push(`ccxtStop: ${e3.message}`);
  }

  return { success: false, message: errors.join(" | ") };
}

/**
 * Actual fill price of the most recent closing trade for a position.
 * Falls back to closed-order averages when the exchange/CCXT config does not
 * expose fetchMyTrades. Returns null when nothing matches (caller falls back
 * to SL/TP estimates).
 */
async function fetchRecentFillPriceFromExchange(exchange, marketSymbol, side, openedAt = 0) {
  try {
    let fills = [];
    try {
      fills = await exchange.fetchMyTrades(marketSymbol, openedAt || undefined, 10);
    } catch {
      const orders = await exchange.fetchClosedOrders(marketSymbol, openedAt || undefined, 10);
      fills = orders
        .filter((o) => o.filled > 0 && o.average)
        .map((o) => ({ price: o.average, timestamp: o.timestamp, side: o.side }));
    }

    if (!Array.isArray(fills) || fills.length === 0) return null;

    const closingSide = side === "LONG" ? "sell" : "buy";
    const relevant = fills
      .filter((f) => {
        const fSide = (f.side || "").toLowerCase();
        const fTs = f.timestamp || 0;
        return fSide === closingSide && fTs >= (openedAt || 0);
      })
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    if (relevant.length === 0) return null;

    const fillPrice = parseFloat(relevant[0].price || relevant[0].cost / relevant[0].amount || 0);
    return fillPrice > 0 ? fillPrice : null;
  } catch {
    return null;
  }
}

/**
 * Sum actual trading fees (USDT, absolute) from fills since `openedAt`.
 * Covers both entry and exit fills in the window. Returns null when
 * unavailable (caller falls back to notional × feeRate estimate).
 */
async function fetchRecentFillFeeFromExchange(exchange, marketSymbol, openedAt = 0) {
  try {
    const fills = await exchange.fetchMyTrades(marketSymbol, openedAt || undefined, 50);
    if (!Array.isArray(fills) || fills.length === 0) return null;

    const relevant = fills.filter((f) => (f.timestamp || 0) >= (openedAt || 0));
    if (relevant.length === 0) return null;

    let total = 0;
    let found = false;
    for (const f of relevant) {
      const single = f.fee && Number.isFinite(f.fee.cost) ? Math.abs(f.fee.cost) : 0;
      const multi = Array.isArray(f.fees)
        ? f.fees.reduce((s, x) => s + (Number.isFinite(x?.cost) ? Math.abs(x.cost) : 0), 0)
        : 0;
      const fee = single || multi;
      if (fee > 0) { total += fee; found = true; }
    }
    return found ? total : null;
  } catch {
    return null;
  }
}

module.exports = {
  formatPriceToMarket,
  placeTpslWithCcxt,
  fetchRecentFillPriceFromExchange,
  fetchRecentFillFeeFromExchange,
};
