/**
 * smc-swing-gates.test.js — Sprint 13 Swing gates, RR SSOT, confidence recalibration
 */
"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const {
  resolveSwingGateFlags,
  applySmcFundingGuard,
  buildSmcEntryFeatures,
  buildCostModelMeta,
  holdHoursBetween,
  sweetSpotPts,
  SMC_ML_CSV_COLUMNS,
  DEFAULT_SWING_MAX_HOLD_HOURS,
} = require("#core/strategy-engine/af/smcEntry.js");
const { TRADE_EXPORT_COLUMNS } = require("#shared/csv/tradeExportCsv.js");

test("SWING-FLAGS: resolveSwingGateFlags defaults + typeOverrides", () => {
  const flags = resolveSwingGateFlags({
    typeOverrides: {
      Swing: {
        smcBlockVolatile: true,
        smcRequireObRetest: true,
        maxHoldHours: 120,
        smcFundingGuard: true,
        smcMaxFundingRate: 0.0002,
        smcHoldWarnHours: 168,
        swingMarketingBlocked: true,
      },
    },
  });
  assert.equal(flags.smcBlockVolatile, true);
  assert.equal(flags.smcRequireObRetest, true);
  assert.equal(flags.maxHoldHours, 120);
  assert.equal(flags.smcFundingGuard, true);
  assert.equal(flags.smcMaxFundingRate, 0.0002);
  assert.equal(flags.smcHoldWarnHours, 168);
  assert.equal(flags.swingMarketingBlocked, true);
  assert.equal(DEFAULT_SWING_MAX_HOLD_HOURS, null, "TIME_STOP OFF by default");
});

test("SWING-FLAGS: resolveSwingGateFlags without maxHoldHours → TIME_STOP OFF", () => {
  const flags = resolveSwingGateFlags({ typeOverrides: { Swing: {} } });
  assert.equal(flags.maxHoldHours, null);
});

test("SWING-FUNDING: blocks LONG on extreme positive funding, SHORT on extreme negative", () => {
  const longBlocked = applySmcFundingGuard({
    signal: "LONG", fundingRate: 0.0003, enabled: true, maxAbsRate: 0.0002,
  });
  assert.equal(longBlocked.allow, false);
  assert.equal(longBlocked.reason, "funding_long_premium");
  assert.ok(longBlocked.fundingForecast24h != null);

  const shortBlocked = applySmcFundingGuard({
    signal: "SHORT", fundingRate: -0.0003, enabled: true, maxAbsRate: 0.0002,
  });
  assert.equal(shortBlocked.allow, false);

  const longOk = applySmcFundingGuard({
    signal: "LONG", fundingRate: 0.0001, enabled: true, maxAbsRate: 0.0002,
  });
  assert.equal(longOk.allow, true);

  const off = applySmcFundingGuard({
    signal: "LONG", fundingRate: 0.01, enabled: false,
  });
  assert.equal(off.allow, true);

  const failOpen = applySmcFundingGuard({
    signal: "LONG", fundingRate: null, enabled: true,
  });
  assert.equal(failOpen.allow, true);
});

test("CONF-SWEETSPOT: extremes score lower than peak (inverted-confidence fix)", () => {
  const peak = sweetSpotPts(1.5, { peak: 1.5, inner: 0.3, outer: 1.5, maxPts: 14, floor: 2 });
  const extreme = sweetSpotPts(4.0, { peak: 1.5, inner: 0.3, outer: 1.5, maxPts: 14, floor: 2 });
  assert.ok(peak > extreme, `peak ${peak} should beat extreme ${extreme}`);
  assert.equal(extreme, 2);
});

test("CSV-COLS: Swing ML columns live in SMC_ML_CSV_COLUMNS, not TRADE_EXPORT_COLUMNS", () => {
  const keys = new Set(TRADE_EXPORT_COLUMNS.map(([k]) => k));
  assert.ok(keys.has("entryReasons"), "CORE must include entryReasons");
  for (const [k] of SMC_ML_CSV_COLUMNS) {
    assert.ok(!keys.has(k), `stale ML column ${k} must not be in TRADE_EXPORT_COLUMNS`);
  }
});

test("FEATURES: fundingRateAtEntry + holdHours helpers", () => {
  const feats = buildSmcEntryFeatures(
    {
      closes: [100, 101],
      highs: [101, 102],
      lows: [99, 100],
      volumes: [100, 150],
      volSMA: [100, 100],
      atr: [2, 2],
    },
    1,
    { obConfluence: true },
    { atr: 2, price: 101, timestamp: Date.UTC(2026, 6, 13, 10, 0, 0), fundingRate: 0.0001 },
  );
  assert.equal(feats.fundingRateAtEntry, 0.0001);
  assert.equal(feats.fundingForecast24h, 0.0003);
  assert.equal(feats.hourUtc, 10);

  const hold = holdHoursBetween(
    Date.UTC(2026, 6, 1, 0, 0, 0),
    Date.UTC(2026, 6, 11, 0, 0, 0),
  );
  assert.equal(hold, 240);
});

test("COST-MODEL: buildCostModelMeta documents Fee=0 when fees off", () => {
  const on = buildCostModelMeta({ enableFees: true, feeRate: 0.0006 });
  assert.equal(on.enableFees, true);
  assert.ok(!/WARNING/.test(on.note));

  const off = buildCostModelMeta({ enableFees: false });
  assert.equal(off.enableFees, false);
  assert.ok(/WARNING/.test(off.note));
});
