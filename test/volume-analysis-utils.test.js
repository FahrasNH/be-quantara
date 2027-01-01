"use strict";

const { test } = require("node:test");
const assert = require("assert");
const {
  relativeVolume,
  calculateCLV,
  classifySpread,
  percentileRank,
} = require("#core/strategy-engine/af/volumeAnalysisUtils.js");

test("relativeVolume matches SMA(20) within 0.001", () => {
  const volumes = Array.from({ length: 30 }, (_, i) => 100 + i);
  const rel = relativeVolume(volumes, 29, 20);
  const sma = volumes.slice(10, 30).reduce((a, b) => a + b, 0) / 20;
  assert.ok(Math.abs(rel - volumes[29] / sma) < 0.001);
});

test("CLV mid for normal candle", () => {
  assert.ok(Math.abs(calculateCLV(110, 100, 105) - 0.5) < 1e-9);
});

test("CLV guard high==low → 0.5", () => {
  assert.strictEqual(calculateCLV(100, 100, 100), 0.5);
});

test("classifySpread wide/narrow vs ATR", () => {
  const wide = classifySpread(110, 100, 5, 1.3, 0.7, 4); // spread 10 >= 6.5
  assert.strictEqual(wide.isWideSpread, true);
  assert.strictEqual(wide.avgSpread, 4);
  const narrow = classifySpread(101, 100, 5, 1.3, 0.7); // spread 1 <= 3.5
  assert.strictEqual(narrow.isWideSpread, false);
  assert.strictEqual(narrow.isNarrowSpread, true);
  assert.strictEqual(narrow.avgSpread, null);
});

test("percentileRank returns 0-100", () => {
  const series = Array.from({ length: 50 }, (_, i) => i);
  const p = percentileRank(series, 49, 50);
  assert.ok(p >= 99 && p <= 100);
});
