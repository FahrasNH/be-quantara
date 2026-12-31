"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const ccxt = require("ccxt");
const database = require("../src/infrastructure/db/database");
const historical = require("../src/modules/backtest/services/HistoricalKlinesService");

const DAY = 86_400_000;
const start = Date.UTC(2023, 0, 1);
const candle = (timestamp, close = 100) => ({
  timestamp,
  date: new Date(timestamp).toISOString(),
  open: close,
  high: close + 2,
  low: close - 2,
  close,
  volume: 10,
});

test("Trend Surge spot data is persisted and only missing candles are fetched", async (t) => {
  const originalFetch = ccxt.bitget.prototype.fetchOHLCV;
  const originalRead = database.getCachedCandlesInRangeForBacktest;
  const originalWrite = database.cacheCandles;
  const persisted = [];
  const calls = [];

  database.getCachedCandlesInRangeForBacktest = async (exchange, symbol, timeframe, from, to) =>
    persisted
      .filter(row => row.exchange === exchange && row.symbol === symbol && row.timeframe === timeframe)
      .map(row => row.candle)
      .filter(row => row.timestamp >= from && row.timestamp <= to);
  database.cacheCandles = async (exchange, symbol, timeframe, candles) => {
    for (const value of candles) persisted.push({ exchange, symbol, timeframe, candle: value });
  };
  ccxt.bitget.prototype.fetchOHLCV = async (_symbol, timeframe, since, limit, params) => {
    calls.push({ timeframe, since, limit, params });
    return Array.from({ length: limit }, (_, i) => {
      const value = candle(since + i * DAY);
      return [value.timestamp, value.open, value.high, value.low, value.close, value.volume];
    });
  };

  t.after(() => {
    historical._clearCaches();
    database.getCachedCandlesInRangeForBacktest = originalRead;
    database.cacheCandles = originalWrite;
    ccxt.bitget.prototype.fetchOHLCV = originalFetch;
  });

  historical._clearCaches();
  let source = await historical.createSpotSource(null, "bitget");
  const end = start + 3 * DAY - 1;
  const firstRun = await source.read("BTC/USDT", "1d", start, end);
  assert.equal(firstRun.length, 3);
  assert.equal(calls.length, 1, "first run fetches the un-cached range once");
  assert.equal(persisted[0].symbol, "BTCUSDT:SPOT");
  assert.equal(calls[0].params.useHistoryEndpoint, true);

  historical._clearCaches();
  source = await historical.createSpotSource(null, "bitget");
  const secondRun = await source.read("BTC/USDT", "1d", start, end);
  assert.equal(secondRun.length, 3);
  assert.equal(calls.length, 1, "a new worker reuses the PostgreSQL cache");

  persisted.splice(0, persisted.length, persisted[0], persisted[2]);
  historical._clearCaches();
  source = await historical.createSpotSource(null, "bitget");
  const repaired = await source.read("BTC/USDT", "1d", start, end);
  assert.equal(repaired.length, 3);
  assert.equal(calls.length, 2, "partial cache fetches only the missing range");
  assert.equal(calls[1].since, start + DAY);
  assert.equal(persisted.length, 3, "the recovered candle is added to persistent cache");
  assert.deepEqual(repaired.map(row => row.timestamp), [start, start + DAY, start + 2 * DAY]);
});
