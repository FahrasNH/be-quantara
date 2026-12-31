"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  HOUR,
  DAY,
  validateBars,
  simulateBreakoutStorm,
} = require("../src/core/strategy-engine/ts/breakoutStorm");

const candle = (timestamp, close = 100) => ({
  timestamp,
  date: new Date(timestamp).toISOString(),
  open: close,
  high: close + 1,
  low: close - 1,
  close,
  volume: 10,
});

test("Breakout Storm fills Binance sparse 1h OHLCV gaps as flat zero-volume bars", () => {
  const start = Date.parse("2020-01-01T00:00:00.000Z");
  const until = Date.parse("2026-12-31T00:00:00.000Z");
  const groups = [
    ["2020-02-09T02:00:00.000Z", 1],
    ["2020-02-19T12:00:00.000Z", 5],
    ["2020-03-04T10:00:00.000Z", 1],
    ["2020-04-25T02:00:00.000Z", 2],
    ["2020-06-28T02:00:00.000Z", 3],
    ["2020-11-30T06:00:00.000Z", 1],
    ["2020-12-21T14:00:00.000Z", 4],
    ["2020-12-25T02:00:00.000Z", 1],
    ["2021-02-11T04:00:00.000Z", 1],
    ["2021-03-06T02:00:00.000Z", 1],
    ["2021-04-20T02:00:00.000Z", 2],
    ["2021-04-25T05:00:00.000Z", 3],
    ["2021-08-13T02:00:00.000Z", 4],
    ["2021-09-29T07:00:00.000Z", 2],
    ["2023-03-24T13:00:00.000Z", 1],
  ];
  const missing = new Set();
  for (const [date, count] of groups) {
    const first = Date.parse(date);
    for (let i = 0; i < count; i++) missing.add(first + i * HOUR);
  }
  const raw = [];
  for (let timestamp = start; timestamp < until; timestamp += HOUR) {
    if (!missing.has(timestamp)) raw.push(candle(timestamp));
  }

  const complete = validateBars(raw, HOUR, start, until, "spot 1h", { fillSparseGaps: true });
  const synthetic = complete.filter(bar => bar.filled);
  assert.equal(raw.length, 61_312);
  assert.equal(complete.length, 61_344);
  assert.equal(synthetic.length, 32);
  assert.equal(synthetic[0].timestamp, Date.parse("2020-02-09T02:00:00.000Z"));
  assert.equal(synthetic[0].open, 100);
  assert.equal(synthetic[0].high, 100);
  assert.equal(synthetic[0].low, 100);
  assert.equal(synthetic[0].close, 100);
  assert.equal(synthetic[0].volume, 0);
});

test("Breakout Storm simulation accepts one bounded missing execution hour and reports it", () => {
  const from = Date.parse("2024-01-01T00:00:00.000Z");
  const until = from + DAY;
  const daily = [];
  for (let timestamp = from - 400 * DAY; timestamp < until; timestamp += DAY) {
    daily.push(candle(timestamp));
  }
  const spotHours = [];
  const perpHours = [];
  for (let timestamp = from; timestamp < until; timestamp += HOUR) {
    if (timestamp !== from + 7 * HOUR) spotHours.push(candle(timestamp));
    perpHours.push(candle(timestamp));
  }

  const result = simulateBreakoutStorm({ daily, spotHours, perpHours, funding: [] }, {
    from,
    until,
    capital: 1_000,
    enableFees: false,
    enableSlippage: false,
  });
  assert.equal(result.dataQuality.spotHourlySyntheticBars, 1);
  assert.equal(result.dataQuality.dailySyntheticBars, 0);
  assert.equal(result.dataQuality.perpetualHourlySyntheticBars, 0);
});

test("Breakout Storm still rejects large gaps and keeps strict validation by default", () => {
  const start = Date.parse("2024-01-01T00:00:00.000Z");
  const until = start + 24 * HOUR;
  const rows = [];
  for (let i = 0; i < 24; i++) {
    if (i < 5 || i > 11) rows.push(candle(start + i * HOUR));
  }

  assert.throws(() => validateBars(rows, HOUR, start, until, "spot 1h"), /7\/24 candle hilang/);
  assert.throws(() => validateBars(rows, HOUR, start, until, "spot 1h", { fillSparseGaps: true }), /pengisian dibatasi/);
});
