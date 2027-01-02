// Pure inverse Coin-M accounting helpers.
// Bitget UTA Coin-Futures quantity is quote/USD, while margin, PnL and fees are
// settled in BTC. Keeping the equations here prevents individual strategies and
// adapters from applying linear USDT-M math to an inverse contract.

function finite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function directionSign(side) {
  return String(side || "").toUpperCase().startsWith("SHORT") ? -1 : 1;
}

function inversePnlBtc(side, entryPrice, exitPrice, quantityUsd) {
  const entry = finite(entryPrice);
  const exit = finite(exitPrice);
  const qty = Math.abs(finite(quantityUsd));
  if (!(entry > 0) || !(exit > 0) || !(qty >= 0)) return 0;
  return directionSign(side) * qty * (1 / entry - 1 / exit);
}

function inverseFeeBtc(price, quantityUsd, feeRate) {
  const px = finite(price);
  const qty = Math.abs(finite(quantityUsd));
  const rate = Math.max(0, finite(feeRate));
  return px > 0 ? qty * rate / px : 0;
}

function inverseRoundTripFeeBtc(entryPrice, exitPrice, quantityUsd, feeRate) {
  return inverseFeeBtc(entryPrice, quantityUsd, feeRate)
    + inverseFeeBtc(exitPrice, quantityUsd, feeRate);
}

function inverseUnitRiskBtc(entryPrice, stopPrice) {
  const entry = finite(entryPrice);
  const stop = finite(stopPrice);
  return entry > 0 && stop > 0 ? Math.abs(1 / entry - 1 / stop) : 0;
}

function inverseRiskQuantityUsd(riskBtc, entryPrice, stopPrice) {
  const risk = Math.abs(finite(riskBtc));
  const unitRisk = inverseUnitRiskBtc(entryPrice, stopPrice);
  return unitRisk > 0 ? risk / unitRisk : 0;
}

function inverseMarginBtc(entryPrice, quantityUsd, leverage = 1) {
  const px = finite(entryPrice);
  const qty = Math.abs(finite(quantityUsd));
  const lev = Math.max(1, finite(leverage, 1));
  return px > 0 ? qty / px / lev : 0;
}

function quoteUsdToBtc(quoteUsd, price) {
  const px = finite(price);
  return px > 0 ? finite(quoteUsd) / px : 0;
}

function btcToQuoteUsd(btc, price) {
  return finite(btc) * finite(price);
}

function linearPnl(side, entryPrice, exitPrice, quantityBase) {
  return directionSign(side) * (finite(exitPrice) - finite(entryPrice)) * Math.abs(finite(quantityBase));
}

module.exports = {
  finite,
  directionSign,
  inversePnlBtc,
  inverseFeeBtc,
  inverseRoundTripFeeBtc,
  inverseRiskQuantityUsd,
  inverseUnitRiskBtc,
  inverseMarginBtc,
  quoteUsdToBtc,
  btcToQuoteUsd,
  linearPnl,
};
