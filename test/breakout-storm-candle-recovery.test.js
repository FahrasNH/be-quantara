"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const ccxt = require("ccxt");
const db = require("../src/infrastructure/db/database");
const history = require("../src/modules/backtest/services/HistoricalKlinesService");
const pool = require("../src/modules/backtest/services/BacktestCandleCache");
const { dateRange, readFundingHistory, runBreakoutStormJob } =
  require("../src/modules/backtest/services/breakoutStormBacktest");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = Date.UTC(2020, 0, 1);
const contract = "BTC/USDT:USDT";
const at = i => start + i * HOUR;
const bar = timestamp => ({ timestamp, open: 100, high: 101, low: 99, close: 100, volume: 1 });
const raw = timestamp => [timestamp, 100, 101, 99, 100, 1];
const page = (since, limit) => Array.from({ length: limit }, (_, i) => raw(since + i * HOUR));
const job = () => ({ progress() {}, done() {} });
const options = {
  sym: "BTCUSDT", strategyKey: "BREAKOUT_RETEST", periodId: "custom",
  customStart: "2020-01-01", customEnd: "2020-01-02", exchangeType: "binance",
};

test.beforeEach(() => history._clearCaches());
test.afterEach(() => history._clearCaches());

test("a 54,405/61,344 cache hit must recover the missing prefix and persist it for the next worker", async t => {
  const saved = Array.from({ length: 54_405 }, (_, i) => bar(at(i + 6_939)));
  t.mock.method(db, "getCachedCandlesInRangeForBacktest", async () => saved);
  t.mock.method(db, "cacheCandles", async (venue, symbol, tf, candles) => {
    assert.deepEqual([venue, symbol, tf], ["binance", "BTCUSDT", "1h"]);
    assert.ok(candles.every(c => !c.filled && c.timestamp < at(6_939)));
    saved.push(...candles);
  });
  const limits = [];
  t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async (symbol, tf, since, limit, params) => {
    assert.equal(symbol, contract);
    assert.equal(since, at(limits.length * 1000));
    assert.equal(params.until, since + limit * HOUR - 1);
    limits.push(limit);
    return page(since, limit);
  });
  const read = () => history.createBinancePerpetualSource().read(contract, "1h", start, at(61_344) - 1);
  const result = await read();
  assert.equal(result.length, 61_344);
  assert.ok(result.every((c, i) => c.timestamp === at(i)));
  assert.deepEqual(limits, [1000, 1000, 1000, 1000, 1000, 1000, 939]);
  assert.equal(saved.length, result.length);
  history._clearCaches();
  const fetch = t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async () => []);
  assert.equal((await read()).length, 61_344);
  assert.equal(fetch.mock.callCount(), 0);
});

test("session and database coverage are combined without trusting synthetic, invalid or duplicate rows", async t => {
  const cached = Array.from({ length: 48 }, (_, i) => bar(at(i)));
  cached[2].filled = true;
  cached[3].low = 102;
  pool.merge("binance", "BTCUSDT", "1h", cached.slice(1, -1));
  t.mock.method(db, "getCachedCandlesInRangeForBacktest", async () => [bar(start), bar(start), bar(start + 1)]);
  t.mock.method(db, "cacheCandles", async () => {});
  const requests = [];
  t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async (_, tf, since, limit) => {
    requests.push([since, limit]);
    return page(since, limit);
  });
  const result = await history.createBinancePerpetualSource().read(contract, "1h", start, at(48) - 1);
  assert.deepEqual(requests, [[at(2), 2], [at(47), 1]]);
  assert.equal(result.length, 48);
  assert.ok(result.every((c, i) => !c.filled && c.timestamp === at(i)));
});

test("a successful page with an internal hole retries only the skipped hour", async t => {
  t.mock.method(db, "getCachedCandlesInRangeForBacktest", async () => []);
  const write = t.mock.method(db, "cacheCandles", async () => {});
  const calls = [];
  t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async (_, tf, since, limit) => {
    calls.push([since, limit]);
    return page(since, limit).filter(r => calls.length > 1 || r[0] !== at(7));
  });
  const source = history.createBinancePerpetualSource();
  assert.equal((await source.read(contract, "1h", start, at(24) - 1)).length, 24);
  assert.deepEqual(calls, [[start, 24], [at(7), 1]]);
  assert.deepEqual(write.mock.calls.map(c => c.arguments[3].length), [23, 1]);
});

function seedJob(t, missingPerp, missingSpot = new Set()) {
  t.mock.method(db, "getCachedCandlesInRangeForBacktest", async (venue, symbol, tf, from, to) => {
    const rows = [];
    for (let ts = from; ts <= to; ts += tf === "1d" ? DAY : HOUR) {
      if (symbol === "BTCUSDT" && missingPerp.has(ts)) continue;
      if (symbol === "BTCUSDT:SPOT" && tf === "1h" && missingSpot.has(ts)) continue;
      rows.push(bar(ts));
    }
    return rows;
  });
  return t.mock.method(db, "cacheCandles", async () => {});
}

for (const venue of ["binance", "bitget", "okx"]) {
  test(`${venue} spot and Binance perpetual recover separately in the R3-A job`, async t => {
    const writes = seedJob(t, new Set([start, at(1)]), new Set([at(4)]));
    const spot = t.mock.method(ccxt[venue].prototype, "fetchOHLCV", async (_, tf, since, limit) => page(since, limit));
    const client = history.getPublicClient("binance");
    const futures = t.mock.method(client, "fetchOHLCV", async (_, tf, since, limit) => page(since, limit));
    t.mock.method(client, "fetchFundingRateHistory", async () => [
      { timestamp: start, fundingRate: 0.0001 },
    ]);
    const report = await runBreakoutStormJob(job(), null, { ...options, exchangeType: venue });
    assert.deepEqual(spot.mock.calls.map(c => c.arguments.slice(0, 4)), [["BTC/USDT", "1h", at(4), 1]]);
    assert.deepEqual(futures.mock.calls.map(c => c.arguments.slice(0, 4)), [[contract, "1h", start, 2]]);
    assert.deepEqual(writes.mock.calls.map(c => c.arguments.slice(0, 3)), [
      [venue, "BTCUSDT:SPOT", "1h"], ["binance", "BTCUSDT", "1h"],
    ]);
    assert.equal(report.exchange, venue);
    assert.equal(report.dataInfo["1h"].perpetualExchange, "binance");
    assert.equal(report.dataInfo["1h"].perpetualBars, 48);
    assert.equal(report.dataInfo["1h"].missing, 0);
    assert.equal(report.dataInfo["1h"].fundingEvents, 1);
  });

  test(`${venue} spot retries a clipped response before applying sparse-gap rules`, async t => {
    seedJob(t, new Set(), new Set([at(4), at(5), at(6), at(7)]));
    const calls = [];
    t.mock.method(ccxt[venue].prototype, "fetchOHLCV", async (_, tf, since, limit) => {
      calls.push([since, limit]);
      return page(since, limit).filter(r => calls.length > 1 || r[0] !== at(5));
    });
    const report = await runBreakoutStormJob(job(), null, { ...options, exchangeType: venue, enableFees: false });
    assert.deepEqual(calls, [[at(4), 4], [at(5), 1]]);
    assert.equal(report.dataInfo["1h"].spotBars, 48);
    assert.equal(report.dataInfo["1h"].spotSyntheticBars, 0);
  });
}

test("an unrecoverable prefix fails before funding and is never stored or silently clamped", async t => {
  const write = seedJob(t, new Set([start]));
  const client = history.getPublicClient("binance");
  const fetch = t.mock.method(client, "fetchOHLCV", async () => []);
  const funding = t.mock.method(client, "fetchFundingRateHistory", async () => []);
  await assert.rejects(runBreakoutStormJob(job(), null, options), /perpetual 1h.*1\/48.*2020-01-01T00/);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(funding.mock.callCount(), 0);
  assert.equal(write.mock.callCount(), 0);
});

test("a sparse execution gap is reported and never persisted as an exchange price", async t => {
  const write = seedJob(t, new Set([at(7)]));
  t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async () => []);
  const report = await runBreakoutStormJob(job(), null, { ...options, enableFees: false });
  assert.equal(report.dataInfo["1h"].perpetualBars, 47);
  assert.equal(report.dataInfo["1h"].perpetualSyntheticBars, 1);
  assert.equal(report.dataInfo["1h"].missing, 1);
  assert.equal(write.mock.callCount(), 0);
});

test("funding uses the reported mark, then the real hourly open, and never skips a missing price", async t => {
  t.mock.method(history.getPublicClient("binance"), "fetchFundingRateHistory", async () => [
    { timestamp: start, fundingRate: 0.0001, markPrice: 104 },
    { timestamp: at(8), fundingRate: -0.0001, info: { markPrice: "103" } },
    { timestamp: at(16) + 3, fundingRate: 0.0001, info: { markPrice: "" } },
  ]);
  const read = rows => readFundingHistory("binance", start, at(24), rows, job());
  assert.deepEqual((await read([bar(at(16))])).map(r => r.markPrice), [104, 103, 100]);
  await assert.rejects(read([]), /Harga funding.*2020-01-01T16/);
});

test("cancelled recovery stops before the next page", async t => {
  const controller = new AbortController();
  t.mock.method(db, "getCachedCandlesInRangeForBacktest", async () => []);
  const write = t.mock.method(db, "cacheCandles", async () => {});
  const fetch = t.mock.method(history.getPublicClient("binance"), "fetchOHLCV", async () => {
    controller.abort();
    return page(start, 1000);
  });
  const source = history.createBinancePerpetualSource();
  await assert.rejects(source.read(contract, "1h", start, at(1200) - 1, {
    abortSignal: controller.signal,
  }), { code: "CANCELLED" });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 0);
});

test("custom and max ranges use the same last closed UTC day", t => {
  t.mock.method(Date, "now", () => Date.UTC(2026, 11, 31, 19));
  const expected = { from: start, until: at(61_344) };
  assert.deepEqual(dateRange({ periodId: "max" }), expected);
  assert.deepEqual(dateRange({ ...options, customEnd: "2027-01-01" }), expected);
});
