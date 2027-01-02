"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const history = require("../src/modules/backtest/services/HistoricalKlinesService");
const { runBacktestJob } = require("../src/modules/backtest/services/runBacktestJob");
const { loadPortfolioCandles } = require("../src/modules/trading/services/portfolioCandles");
const { DAY, HOUR } = require("../src/core/strategy-engine/ts/breakoutStorm");

const start = Date.UTC(2020, 0, 1);
const until = start + 2 * DAY;
const strategies = ["AF_BOS_DISPLACEMENT", "TREND_SURGE", "BREAKOUT_STORM", "MEAN_REVERSION"];

// A full indicator warm-up followed by a breakout and a stop. Only the data
// sources are fixtures, so these exercise the job dispatcher and all profiles.
function marketFixture(t, skip = () => false) {
  const source = market => ({
    exchange: "binance", market,
    async read(_, tf, first, last) {
      const rows = [];
      for (let timestamp = first; timestamp <= last; timestamp += history.CANDLE_INTERVAL_MS[tf]) {
        if (skip(tf, timestamp)) continue;
        const day = Math.floor((timestamp - start) / DAY);
        const price = day < -1 && tf !== "4h" ? 500 + day : 510;
        const bar = { timestamp, open: price, close: price, high: price + 1, low: price - 1, volume: day === -1 ? 200 : 100 };
        if (tf === "4h" && timestamp === start - 4 * HOUR) Object.assign(bar, { high: 514, close: 513 });
        if (timestamp === start + HOUR) bar.low = 420;
        rows.push(bar);
      }
      return rows;
    },
  });
  t.mock.method(history, "createSpotSource", async () => source("spot"));
  t.mock.method(history, "createBinancePerpetualSource", () => source("perpetual"));
  t.mock.method(history, "getPublicClient", () => ({
    fetchFundingRateHistory: async () => [{ timestamp: start + HOUR, fundingRate: 0.001, markPrice: 510 }],
  }));
}

async function run(strategyKey, customStart, customEnd = "2020-01-02", periodId = "custom") {
  let report;
  await runBacktestJob({
    abortController: new AbortController(), progress() {}, done(value) { report = value; },
  }, null, {
    strategyKey, sym: "BTCUSDT", periodId, customStart, customEnd,
    exchangeType: "binance", capital: 1000, enableFees: true, enableSlippage: true,
  });
  return report;
}

test("the four fixed jobs share the same start, USD input, BTC book and signed funding convention", async t => {
  marketFixture(t);
  for (const key of strategies) {
    const r = await run(key, "2020-01-01");
    assert.equal(r.dataStart, new Date(start).toISOString());
    assert.equal(r.dataEnd, new Date(until).toISOString());
    assert.equal(r.strategyKey, key);
    assert.equal(r.referencePrice, 510);
    assert.deepEqual(r.spotMarks.map(row => row.timestamp), [start, start + DAY, until]);
    assert.equal(r.spotMarks[0].close, r.referencePrice);
    assert.equal(r.equity.at(-1).date, r.dataEnd);
    assert.equal(r.stats.initialCapital, (1000 / 510).toFixed(8));
    assert.equal(r.marginModel, "coin_m");
    assert.ok(r.trades.length > 0, key);
    for (const trade of r.trades) {
      assert.ok(Date.parse(trade.openTime) >= start);
      const sign = trade.side === "SHORT" ? -1 : 1;
      const gross = sign * trade.size * (1 / trade.entry - 1 / trade.exit);
      assert.equal(trade.sizeUnit, "USD");
      assert.equal(trade.size % 5, 0);
      assert.ok(Math.abs(trade.grossPnl - gross) < 1e-12);
      assert.ok(Math.abs(trade.pnl - (gross - trade.fee + trade.funding)) < 1e-12);
    }
    assert.equal(r.stats.finalCapital, r.equity.at(-1).value.toFixed(8));
  }
});

test("legacy max requests intersect the execution floor and never move an ineligible end", async t => {
  marketFixture(t);
  for (const key of strategies) {
    const r = await run(key, "2017-08-17");
    assert.equal(r.dataStart, new Date(start).toISOString());
    assert.equal(r.dataEnd, new Date(until).toISOString());
    await assert.rejects(run(key, "2017-08-17", "2019-12-31"), /Rentang/);
  }
});

test("maximum range starts on January 1 and stops at the last complete UTC day for every profile", async t => {
  marketFixture(t);
  t.mock.method(Date, "now", () => until + 13 * HOUR);
  for (const key of strategies) {
    const report = await run(key, null, null, "max");
    assert.equal(report.dataStart, new Date(start).toISOString());
    assert.equal(report.dataEnd, new Date(until).toISOString());
    assert.equal(report.spotMarks.at(-1).timestamp, until);
  }
});

test("a missing opening price cannot silently change the BTC conversion basis", () => {
  const next = { timestamp: start + HOUR, open: 10100 };
  assert.throws(() => history.portfolioOpeningPrice([next], start), /konversi/);
  assert.throws(() => history.portfolioOpeningPrice([{ timestamp: start, open: 10000, filled: true }, next], start), /konversi/);
});

test("Hold BTC prices have no warm-up, synthetic closes or prices past the common end", () => {
  const rows = [
    { timestamp: start - HOUR, close: 97 },
    { timestamp: start + DAY - HOUR, close: 110, filled: true },
    { timestamp: until - HOUR, close: 120 },
    { timestamp: until + DAY - HOUR, close: 150 },
  ];
  assert.deepEqual(history.portfolioSpotMarks(rows, start, until, HOUR, 100),
    [{ timestamp: start, close: 100 }, { timestamp: until, close: 120 }]);
});

test("Forge reuses real sparse warm-up bars but cannot advance over missing 5m execution data", async t => {
  let missingExecution = false;
  marketFixture(t, (tf, time) => (tf === "4h" && time === start - 120 * DAY) ||
    (tf === "15m" && time === start - 10 * DAY) ||
    (missingExecution && tf === "5m" && time === start));
  const read = () => loadPortfolioCandles({ strategyKey: "TREND_SURGE", exchange: "bitget" },
    start, start + 300_000, null, new AbortController().signal);
  const { h4, m15, bars } = await read();
  assert.equal(h4.length, 365 * 6 - 1);
  assert.equal(m15.length, 90 * 96 - 1);
  assert.equal(bars.length, 1);
  missingExecution = true;
  await assert.rejects(read(), /5m/);
});
