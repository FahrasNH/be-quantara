"use strict";

// Use the same public, market-specific, closed-candle caches as backtests.
// Never substitute the bot's generic futures feed or generated candles.
const history = require("../../backtest/services/HistoricalKlinesService");
const { readFundingHistory } = require("../../backtest/services/breakoutStormBacktest");
const { DAY, HOUR, validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");

const floor = (t, step) => Math.floor(t / step) * step;

async function readClosed(source, tf, from, until, signal) {
  const step = history.CANDLE_INTERVAL_MS[tf];
  const start = floor(from, step);
  const end = floor(until, step);
  const pair = source.market === "perpetual" ? "BTC/USDT:USDT" : "BTC/USDT";
  const rows = await source.read(pair, tf, start, end - 1, { abortSignal: signal, retryPartial: true });
  return validateBars(rows, step, start, end, source.exchange + " " + tf);
}

async function loadPortfolioCandles(config, from, until, book, signal) {
  const spot = await history.createSpotSource(config.userId, config.exchange);
  const read = (tf, start) => readClosed(spot, tf, start, until, signal);
  const daily = await read("1d", from - 400 * DAY);
  if (config.strategyKey === "TREND_SURGE") {
    const h4 = await read("4h", from - 365 * DAY);
    const m15 = await read("15m", from - 90 * DAY);
    const bars = await read("5m", from);
    return { daily, h4, m15, bars };
  }

  const isFoundry = config.strategyKey === "AF_BOS_DISPLACEMENT";
  const fourHours = isFoundry ? await read("4h", from - 120 * DAY) : null;
  const contract = history.createBinancePerpetualSource();
  const spotHours = await read("1h", from);
  const perpHours = await readClosed(contract, "1h", from, until, signal);
  // Funding precedes entries. Query a full settlement window for an
  // existing short, then keep only events in the unprocessed interval.
  let funding = [];
  if (book?.position?.side === -1 || (isFoundry && book?.position?.side === "SHORT")) {
    const start = from - 8 * HOUR;
    const marks = await readClosed(contract, "1h", start, until, signal);
    funding = (await readFundingHistory(contract.exchange, start, until, marks, { abortController: { signal } }))
      .filter(event => event.timestamp >= from);
  }
  return { daily, ...(isFoundry && { fourHours }), spotHours, perpHours, funding };
}

module.exports = { loadPortfolioCandles };
