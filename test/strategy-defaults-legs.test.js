/**
 * strategyDefaults.js — per-leg typeOverrides + smc isolation + tier COMPONENT_BASE guardrails.
 */
"use strict";

const assert = require("node:assert/strict");
const {
  STRATEGIES,
  MD_COMPONENT_BASE,
  SCALP_GEOMETRY,
} = require("../src/config/strategyDefaults");
const { normalizeStrategyKey, normalizeTradeTypeKey } = require("../src/config/strategyKeyNormalizer");

const MULTI_LEG_KEYS = [
  "MEAN_REVERSION",
  "SUPPLY_AND_DEMAND",
  "STATISTICAL_ARBITRAGE",
];


const MR_PARENT_ONLY = [
  "bbStdDevA", "bbStdDevB", "rsiOversoldA", "rsiOverboughtA",
  "rsiOversoldB", "rsiOverboughtB", "mdAdxGateEnabled", "mdObFvgEnabled",
  "mdAdxPeriod", "mdAdxBalanceMax", "mdAdxImbalanceMin", "mdAdxTransitionConfidenceMult",
  "mdConfluenceAtrMult", "mdNoConfluenceConfidenceMult", "mdWithConfluenceConfidenceBoost",
  "mdFvgScanBars", "mdFvgMinGapPct", "mdObLookback", "mdObDispMult",
];

const PARENT_ONLY_ALL_TIERS = MR_PARENT_ONLY;

const MD_COMPONENTS = ["SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"];

// Per-leg exit mode is valid on typeOverrides (e.g. Wyckoff Scalping BE-trail).
const LEG_ALLOWED_PARENT_KEYS = new Set(["tpMode"]);

function assertNoKeys(cfg, forbidden, label) {
  for (const key of forbidden) {
    assert.ok(!(key in cfg), `${label} must not have parent-only key ${key}`);
  }
  for (const leg of ["Scalping", "Intraday", "Swing"]) {
    const ov = cfg.typeOverrides?.[leg] || {};
    for (const key of forbidden) {
      if (LEG_ALLOWED_PARENT_KEYS.has(key)) continue;
      assert.ok(!(key in ov), `${label}.typeOverrides.${leg} must not have ${key}`);
    }
  }
}

console.log("\n═══ strategyDefaults per-leg SSOT ═══\n");

assert.ok(!STRATEGIES.AGGRESSIVE_SCALPING, "AGGRESSIVE_SCALPING preset removed");
assert.ok(!STRATEGIES.DAY_TRADING, "DAY_TRADING preset removed");
assert.ok(!STRATEGIES.SWING_TRADING, "SWING_TRADING preset removed");

// ── Tier COMPONENT_BASE blocks exist ─────────────────────────────────────────
assert.ok(MD_COMPONENT_BASE.emaFast === 9, "MD_COMPONENT_BASE has shared geometry");
assert.ok(!("mdAdxGateEnabled" in MD_COMPONENT_BASE), "MD_COMPONENT_BASE excludes MR parent knobs");

for (const key of MULTI_LEG_KEYS) {
  const cfg = STRATEGIES[key];
  assert.ok(cfg, `${key} must exist`);
  assert.ok(cfg.typeOverrides?.Scalping?.atrMinMult != null, `${key} Scalping atrMinMult`);
  assert.ok(cfg.typeOverrides?.Intraday?.atrMinMult != null, `${key} Intraday atrMinMult`);
  assert.ok(cfg.typeOverrides?.Swing?.atrMinMult != null, `${key} Swing atrMinMult`);
  const scalp = cfg.typeOverrides.Scalping;
    assert.equal(scalp.slAtrMult, SCALP_GEOMETRY.slAtrMult, `${key} Scalping slAtrMult`);
    assert.equal(scalp.tpAtrMult, SCALP_GEOMETRY.tpAtrMult, `${key} Scalping tpAtrMult`);
  assert.equal(scalp.maxHoldHours, undefined, `${key} Scalping TIME_STOP OFF`);
  const intraday = cfg.typeOverrides.Intraday;
  assert.equal(intraday.maxHoldHours, undefined, `${key} Intraday TIME_STOP OFF`);
  const swing = cfg.typeOverrides.Swing;
  assert.equal(swing.maxHoldHours, undefined, `${key} Swing TIME_STOP OFF`);
}

for (const key of MULTI_LEG_KEYS) {
  const cfg = STRATEGIES[key];
  for (const prop of Object.keys(cfg)) {
    assert.ok(!prop.startsWith("smc"), `${key} must not have top-level ${prop}`);
  }
  for (const leg of ["Scalping", "Intraday", "Swing"]) {
    const ov = cfg.typeOverrides?.[leg] || {};
    for (const prop of Object.keys(ov)) {
      assert.ok(!prop.startsWith("smc"), `${key}.typeOverrides.${leg} must not have ${prop}`);
    }
  }
}

// ── Components must NOT inherit parent-specific knobs ────────────────────────
for (const key of MD_COMPONENTS) {
  assertNoKeys(STRATEGIES[key], PARENT_ONLY_ALL_TIERS, key);
}

// ── Component-specific knobs present (not just tier base) ────────────────────
assert.equal(STRATEGIES.SUPPLY_AND_DEMAND.mdSdConfluenceAtrMult, 0.75);
assert.equal(STRATEGIES.STATISTICAL_ARBITRAGE.mdSaEntryZ, 2.0);
assert.equal(STRATEGIES.STATISTICAL_ARBITRAGE.mdSaEntryZMax, 2.5);
assert.equal(STRATEGIES.STATISTICAL_ARBITRAGE.mdSaZBoostPerUnit, 0);
assert.equal(STRATEGIES.STATISTICAL_ARBITRAGE.mdSaRequireTransitionRegime, true);

// ── Parents retain their specific knobs ──────────────────────────────────────
assert.equal(STRATEGIES.MEAN_REVERSION.mdAdxGateEnabled, true);


const UMBRELLA_KEYS = ["MEAN_DRIFT"];
for (const key of UMBRELLA_KEYS) {
  const cfg = STRATEGIES[key];
  assert.ok(cfg, `${key} umbrella must exist`);
  assert.ok(!cfg.typeOverrides, `${key} umbrella must not have typeOverrides`);
  assert.ok(!cfg.enabledComponents, `${key} umbrella must not have enabledComponents`);
  for (const prop of Object.keys(cfg)) {
    assert.ok(!prop.startsWith("smc"), `${key} umbrella must not have ${prop}`);
    assert.ok(!["emaFast", "atrPeriod", "riskReward"].includes(prop), `${key} umbrella must not have shared geometry ${prop}`);
  }
}
assert.equal(STRATEGIES.AF_BOS_DISPLACEMENT.profileId, "AF-BOS-D1-H4-R1");
assert.equal(STRATEGIES.AF_BOS_DISPLACEMENT.dryRunOnly, true);
assert.equal(STRATEGIES.AF_BOS_DISPLACEMENT.smcUseSequenceEngine, undefined);

assert.equal(normalizeStrategyKey("DAY_TRADING"), "TREND_FOLLOWING");
assert.equal(normalizeStrategyKey("AGGRESSIVE_SCALPING"), "SMART_MONEY_CONCEPTS");
assert.equal(normalizeTradeTypeKey("B"), "Intraday");
assert.equal(normalizeTradeTypeKey("A"), "Scalping");

console.log("  ✓ PDF presets removed; per-leg typeOverrides on all multi-leg strategies");
console.log("  ✓ Scalping RR 2.0 on all multi-leg strategies (TIME_STOP OFF)");
console.log("  ✓ Intraday + Swing TIME_STOP OFF on all multi-leg strategies");
console.log("  ✓ active defaults exclude retired settings");
console.log("  ✓ tier COMPONENT_BASE blocks; components exclude parent-only knobs");
console.log("\nAll strategy-defaults-legs tests passed.\n");
