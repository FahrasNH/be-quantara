"use strict";

// Use the same public, market-specific, closed-candle caches as backtests.
// Never substitute the bot's generic futures feed or generated candles.
const history = require("../../backtest/services/HistoricalKlinesService");
const { readFundingHistory } = require("../../backtest/services/breakoutStormBacktest");
const { DAY, HOUR, validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");

const floor = (t, step) => Math.floor(t / step) * step;
const isShortPosition = position => position?.side === "SHORT" || Number(position?.side) < 0;

async function readClosed(source, tf, from, until, signal, validateOptions = {}) {
  const step = history.CANDLE_INTERVAL_MS[tf];
  const start = floor(from, step);
  const end = floor(until, step);
  const pair = source.market === "perpetual" ? "BTC/USDT:USDT" : "BTC/USDT";
  const rows = await source.read(pair, tf, start, end - 1, { abortSignal: signal, retryPartial: true });
  return validateBars(rows, step, start, end, source.exchange + " " + tf, validateOptions);
}

async function loadPortfolioCandles(config, from, until, book, signal) {
  const isMeanDrift = config.strategyKey === "MEAN_REVERSION";
  const spot = await history.createSpotSource(config.userId, isMeanDrift ? "binance" : config.exchange);
  const read = (tf, start) => readClosed(spot, tf, start, until, signal);
  if (isMeanDrift) {
    const { PROFILE_HISTORY_START, SIGNAL_WARMUP_DAYS, MAX_MEAN_DRIFT_SYNTHETIC_GAP } = require("../../backtest/services/meanDriftBacktest");
    const hasSignalCheckpoint = Number.isSafeInteger(book?.signalState?.lastTime)
      && Array.isArray(book?.signalState?.dailyGroup ?? book?.signalState?.fourHourGroup);
    const signalWarmup = hasSignalCheckpoint
      ? floor(from, HOUR)
      : Math.max(PROFILE_HISTORY_START, Math.floor((from - SIGNAL_WARMUP_DAYS * DAY) / DAY) * DAY);
    const gapPolicy = { fillSparseGaps: true, maxConsecutiveSyntheticBars: MAX_MEAN_DRIFT_SYNTHETIC_GAP };
    const contract = history.createBinancePerpetualSource();
    const [spotHours, perpHours] = await Promise.all([
      readClosed(spot, "1h", signalWarmup, until, signal, gapPolicy),
      readClosed(contract, "1h", from, until, signal, gapPolicy),
    ]);
    let funding = [];
    if (isShortPosition(book?.position)) {
      const start = Math.max(history.MIN_HISTORICAL_MS, from - 8 * HOUR);
      const marks = await readClosed(contract, "1h", start, until, signal, gapPolicy);
      funding = (await readFundingHistory(contract.exchange, start, until, marks, { abortController: { signal } }))
        .filter(event => event.timestamp >= from);
    }
    return { spotHours, perpHours, funding };
  }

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
  const signalWarmup = isMeanDrift
    ? Math.max(history.MIN_HISTORICAL_MS, Math.floor((from - 120 * DAY) / DAY) * DAY)
    : from;
  const spotHours = await read("1h", signalWarmup);
  const perpHours = await readClosed(contract, "1h", from, until, signal);
  // Funding precedes entries. Query a full settlement window for an
  // existing short, then keep only events in the unprocessed interval.
  let funding = [];
  if (isShortPosition(book?.position)) {
    const start = from - 8 * HOUR;
    const marks = await readClosed(contract, "1h", start, until, signal);
    funding = (await readFundingHistory(contract.exchange, start, until, marks, { abortController: { signal } }))
      .filter(event => event.timestamp >= from);
  }
  return { daily, ...(isFoundry && { fourHours }), spotHours, perpHours, funding };
}

module.exports = { loadPortfolioCandles };
