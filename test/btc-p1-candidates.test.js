"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CANDIDATE_CONFIGS,
  resolveCandidateConfig,
  hasOpposingDailyCorrection,
  applySwingCorrectionFilter,
} = require("../src/modules/research/services/btcP1Candidates");

const DAY = 86400000;
const decision = Date.UTC(2025, 2, 15);
const daily = Array.from({ length: 50 }, (_, i) => ({
  timestamp: decision - 50 * DAY + i * DAY,
  open: 100,
  high: 110,
  low: 90,
  close: 100,
  volume: 1,
}));
const latest = daily.at(-1);
const long = (overrides = {}) => ({
  leg: "Swing",
  side: "LONG",
  decision,
  dayClosedAt: latest.timestamp + DAY,
  breakoutKey: "Swing:LONG:30",
  close: latest.close,
  ...overrides,
});

test("research candidates are explicitly disabled from live strategy profiles", () => {
  assert.deepEqual(Object.keys(CANDIDATE_CONFIGS), [
    "swing-correction-30d", "intraday-breakout-quality", "combined",
  ]);
  for (const config of Object.values(CANDIDATE_CONFIGS)) {
    assert.equal(config.status, "RESEARCH_ONLY");
    assert.equal(config.enabled, undefined);
    assert.equal(config.backtestOnly, undefined);
  }
  assert.equal(resolveCandidateConfig("intraday-breakout-quality")
    .intradayBreakoutQuality.maxExtensionAtr, 1.5);
  assert.throws(() => resolveCandidateConfig("unknown"), /Unknown/);
  assert.throws(() => resolveCandidateConfig({
    status: "RESEARCH_ONLY",
    swingCorrectionDays: 30,
    intradayBreakoutQuality: { minBodyAtr: NaN, maxExtensionAtr: 1.5 },
  }), /finite and non-negative/);
});

test("long and short corrections use only complete prior daily closes", () => {
  daily.at(-31).close = 100;
  latest.close = 95;
  assert.equal(hasOpposingDailyCorrection(long(), daily, 30), true);

  const short = long({ side: "SHORT" });
  latest.close = 105;
  assert.equal(hasOpposingDailyCorrection(short, daily, 30), true);

  latest.close = 100;
  assert.equal(hasOpposingDailyCorrection(long(), daily, 30), false);
  assert.equal(hasOpposingDailyCorrection(short, daily, 30), false);
});

test("correction gate fails closed for missing history and a not-yet-closed daily bar", () => {
  daily.at(-31).close = 100;
  latest.close = 95;
  const withoutReference = daily.filter(candle => candle.timestamp !== daily.at(-31).timestamp);
  assert.equal(hasOpposingDailyCorrection(long(), withoutReference, 30), false);
  assert.equal(hasOpposingDailyCorrection(long({ decision: latest.timestamp }), daily, 30), false);
  assert.equal(hasOpposingDailyCorrection(long({ dayClosedAt: latest.timestamp + DAY + 1 }), daily, 30), false);
});

test("candidate filter marks only rejected Swing breakouts unavailable and preserves their identity", () => {
  const rejected = long();
  const acceptedLong = long({ decision: decision + DAY, dayClosedAt: latest.timestamp + DAY });
  latest.close = 95;
  daily.at(-31).close = 100;
  const shortCorrection = long({
    side: "SHORT",
    decision: decision + 2 * DAY,
    dayClosedAt: latest.timestamp + DAY,
  });
  const intraday = {
    leg: "Intraday",
    side: "LONG",
    decision: decision + 3 * DAY,
    breakoutKey: "Intraday:LONG:hour-1",
  };
  const alreadyUnavailable = { leg: "Swing", unavailable: true, filterReason: "OTHER" };

  const result = applySwingCorrectionFilter(
    [rejected, acceptedLong, shortCorrection, intraday, alreadyUnavailable],
    daily,
    30,
  );
  assert.notEqual(result[0].unavailable, true);
  assert.notEqual(result[1].unavailable, true);
  assert.equal(result[2].unavailable, true);
  assert.equal(result[2].filterReason, "SWING_NO_OPPOSING_30D_CORRECTION");
  assert.equal(result[2].breakoutKey, shortCorrection.breakoutKey);
  assert.deepEqual(result[3], intraday);
  assert.equal(result[4], alreadyUnavailable);
});

test("invalid correction lookbacks fail before candidate replay", () => {
  assert.throws(() => applySwingCorrectionFilter([], daily, 0), /positive integer/);
  assert.throws(() => applySwingCorrectionFilter([], daily, 30.5), /positive integer/);
});
