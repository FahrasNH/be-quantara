/**
 * liveTradeTypeGate.test.js — Sprint 14 live-safety: Scalping stays backtest-only
 */
"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const {
  isTypeLiveEligible,
  DEFAULT_LIVE_ELIGIBLE_TYPES,
} = require("#config/liveTradeTypeGate.js");

test("LIVE-GATE: no Foundry profile, alias or archived component can trade live", () => {
  const keys = ["AF_BOS_DISPLACEMENT", "AF", "ADAPTIVE_FUSION", "SMART_MONEY_CONCEPTS",
    "WYCKOFF", "VOLUME_SPREAD_ANALYSIS", "AF_SMC", "AF_WYCKOFF", "AF_VSA"];
  for (const key of keys) {
    for (const type of ["Scalping", "Intraday", "Swing"]) {
      assert.equal(isTypeLiveEligible(key, type), false, key + " " + type);
    }
  }
});

test("LIVE-GATE: other strategies keep Intraday + Swing live-eligible", () => {
  assert.equal(isTypeLiveEligible("MEAN_REVERSION", "Scalping"), false);
  assert.equal(isTypeLiveEligible("MEAN_REVERSION", "Intraday"), true);
  assert.equal(isTypeLiveEligible("MEAN_REVERSION", "Swing"), true);
  assert.deepEqual(DEFAULT_LIVE_ELIGIBLE_TYPES, ["Intraday", "Swing"]);
});

test("LIVE-GATE: missing type is not eligible", () => {
  assert.equal(isTypeLiveEligible("SMART_MONEY_CONCEPTS", null), false);
  assert.equal(isTypeLiveEligible("SMART_MONEY_CONCEPTS", ""), false);
});
