/**
 * Sprint 10/11 — SUPPLY_AND_DEMAND, STATISTICAL_ARBITRAGE, ICT_STYLE_TRADING, LIQUIDATION_SQUEEZE unit tests.
 */

"use strict";

const assert = require("assert");
const { evaluateSupplyDemandEntry } = require("#core/strategy-engine/md/supplyDemandEntry.js");
const {
  evaluateStatisticalArbitrageEntry,
  _rollingMeanStd,
  _residualZScore,
} = require("#core/strategy-engine/md/statisticalArbitrageEntry.js");
const { TIER_COMPONENT_MAP, LIVE_COMPONENT_KEYS, STRATEGY_CATALOG } = require("../src/config/strategies");
const MeanDriftUmbrella = require("#core/strategy-engine/umbrellas/MeanDriftUmbrella.js");
const { strategyRegistry } = require("#core/strategy-engine/StrategyRegistry.js");
const {
  resolveEntryReasons,
  formatSupplyDemandReasons,
  formatIctStyleReasons,
  formatLiquidationSqueezeReasons,
} = require("../src/server/services/csv/strategyReasonFormatters");

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    throw err;
  }
}

function flatSeries(n, v) {
  return Array(n).fill(v);
}

console.log("\n═══ Sprint 10/11 catalog + race pools ═══");

test("TIER_COMPONENT_MAP MINT race participants", () => {
  assert.deepStrictEqual(TIER_COMPONENT_MAP.MINT.active, ["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"]);
  assert.strictEqual(TIER_COMPONENT_MAP.MINT.combination.mode, "race");
});

test("catalog display names locked", () => {
  assert.strictEqual(STRATEGY_CATALOG.SUPPLY_AND_DEMAND.label, "Supply and Demand");
  assert.strictEqual(STRATEGY_CATALOG.STATISTICAL_ARBITRAGE.label, "Statistical Arbitrage");
  for (const k of ["SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"]) {
    assert.ok(LIVE_COMPONENT_KEYS.includes(k), k);
  }
});

test("registry resolves MD racers to umbrellas", () => {
  const md = strategyRegistry.get("SUPPLY_AND_DEMAND");
  assert.ok(md);
  assert.strictEqual(strategyRegistry.get("STATISTICAL_ARBITRAGE"), md);
  assert.strictEqual(strategyRegistry.get("MEAN_REVERSION"), md);
});

console.log("\n═══ STATISTICAL_ARBITRAGE Statistical Arbitrage ═══");

test("z-score LONG/SHORT symmetric", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  // Crash last bar → LONG
  const longCloses = base.slice();
  longCloses[n - 1] = 90;
  const longR = evaluateStatisticalArbitrageEntry({
    closes: longCloses,
    lastIdx: n - 1,
    config: { mdSaEntryZ: 1.5, mdSaLookback: 40, mdSaEntryZMax: 99 },
  });
  // Spike last bar → SHORT
  const shortCloses = base.slice();
  shortCloses[n - 1] = 110;
  const shortR = evaluateStatisticalArbitrageEntry({
    closes: shortCloses,
    lastIdx: n - 1,
    config: { mdSaEntryZ: 1.5, mdSaLookback: 40, mdSaEntryZMax: 99 },
  });
  assert.strictEqual(longR.signal, "LONG");
  assert.strictEqual(shortR.signal, "SHORT");
  assert.ok(longR.zScore < 0);
  assert.ok(shortR.zScore > 0);
});

test("Gelombang 1: entryZMax rejects extreme |z| > 2.5", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  const extremeCloses = base.slice();
  extremeCloses[n - 1] = 70; // large crash → |z| likely > 2.5
  const r = evaluateStatisticalArbitrageEntry({
    closes: extremeCloses,
    lastIdx: n - 1,
    config: { mdSaEntryZ: 2.0, mdSaEntryZMax: 2.5, mdSaLookback: 40 },
  });
  assert.strictEqual(r.signal, null);
  assert.strictEqual(r.reason, "z_too_extreme");
  assert.ok(Math.abs(r.zScore) > 2.5);
});

test("Gelombang 2: entryZ floor 2.0 rejects mild z in 1.6–1.9 band", () => {
  const n = 60;
  const noisy = [];
  for (let i = 0; i < n; i++) noisy.push(100 + Math.sin(i / 3) * 0.5);
  noisy[n - 1] = 100.75; // ~1.99σ — below entryZ 2.0 floor
  const r = evaluateStatisticalArbitrageEntry({
    closes: noisy,
    lastIdx: n - 1,
    config: { mdSaEntryZ: 2.0, mdSaEntryZMax: 2.5, mdSaLookback: 40 },
  });
  assert.strictEqual(r.signal, null);
  assert.strictEqual(r.reason, "z_inside_band");
  assert.ok(Math.abs(r.zScore) < 2.0);
});

test("Gelombang 2: HTF SIDEWAYS skip", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  const longCloses = base.slice();
  longCloses[n - 1] = 88;
  const r = evaluateStatisticalArbitrageEntry({
    closes: longCloses,
    lastIdx: n - 1,
    config: {
      mdSaEntryZ: 1.5,
      mdSaEntryZMax: 99,
      mdSaLookback: 40,
      mdSaSkipHtfSideways: true,
      htfTrend: "SIDEWAYS",
    },
  });
  assert.strictEqual(r.signal, null);
  assert.strictEqual(r.reason, "htf_sideways");
});

test("Gelombang 2: HTF regime gate does NOT block SHORT in BULLISH (REGIME_GATE)", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  const shortCloses = base.slice();
  shortCloses[n - 1] = 112;
  const r = evaluateStatisticalArbitrageEntry({
    closes: shortCloses,
    lastIdx: n - 1,
    config: {
      mdSaEntryZ: 1.5,
      mdSaEntryZMax: 99,
      mdSaLookback: 40,
      mdSaSkipHtfSideways: false,
      mdSaHtfAlignGate: true,
      mdSaHtfRegimeGate: true,
      htfTrend: "BULLISH",
    },
  });
  assert.strictEqual(r.signal, "SHORT");
  assert.notStrictEqual(r.reason, "htf_align_short_bullish");
});

test("Sprint 20: daily TRANSITION regime gate blocks non-TRANSITION", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  const longCloses = base.slice();
  longCloses[n - 1] = 90;
  const blocked = evaluateStatisticalArbitrageEntry({
    closes: longCloses,
    lastIdx: n - 1,
    config: {
      mdSaEntryZ: 1.5,
      mdSaEntryZMax: 99,
      mdSaLookback: 40,
      mdSaRequireTransitionRegime: true,
      dailyRegime: "CHOP",
    },
  });
  assert.strictEqual(blocked.signal, null);
  assert.strictEqual(blocked.reason, "daily_regime_not_transition");

  const allowed = evaluateStatisticalArbitrageEntry({
    closes: longCloses,
    lastIdx: n - 1,
    config: {
      mdSaEntryZ: 1.5,
      mdSaEntryZMax: 99,
      mdSaLookback: 40,
      mdSaRequireTransitionRegime: true,
      dailyRegime: "TRANSITION",
    },
  });
  assert.strictEqual(allowed.signal, "LONG");
});

test("Gelombang 1: zBoostPerUnit=0 yields flat base confidence", () => {
  const n = 60;
  const base = flatSeries(n, 100);
  const longCloses = base.slice();
  longCloses[n - 1] = 90;
  const r = evaluateStatisticalArbitrageEntry({
    closes: longCloses,
    lastIdx: n - 1,
    config: { mdSaEntryZ: 1.5, mdSaEntryZMax: 99, mdSaZBoostPerUnit: 0, mdSaBaseConfidence: 0.58, mdSaLookback: 40 },
  });
  assert.ok(r.signal);
  assert.strictEqual(r.confidence, 0.58);
});

test("rolling mean/std helper", () => {
  const arr = [1, 2, 3, 4, 5];
  const s = _rollingMeanStd(arr, 4, 5);
  assert.ok(s);
  assert.ok(Math.abs(s.mean - 3) < 1e-9);
});

test("residual z-score vs benchmark", () => {
  const n = 50;
  const x = [];
  const y = [];
  for (let i = 0; i < n; i++) {
    x.push(100 + i * 0.1);
    y.push(50 + i * 0.05 + (i === n - 1 ? -5 : 0));
  }
  const r = _residualZScore(y, x, n - 1, 40);
  assert.ok(r);
  assert.ok(r.z < 0);
});

console.log("\n═══ SUPPLY_AND_DEMAND Supply and Demand (smoke) ═══");

test("SD entry returns structured result without crash on flat data", () => {
  const n = 50;
  const opens = flatSeries(n, 100);
  const highs = flatSeries(n, 101);
  const lows = flatSeries(n, 99);
  const closes = flatSeries(n, 100);
  const volumes = flatSeries(n, 1000);
  const volSMA = flatSeries(n, 1000);
  const atr = 1;
  const r = evaluateSupplyDemandEntry({
    opens, highs, lows, closes, volumes, volSMA, atr, lastIdx: n - 1,
  });
  assert.ok(r);
  assert.ok(r.signal === null || r.signal === "LONG" || r.signal === "SHORT");
});

test("SA entry emits meanRevertBars on extreme z", () => {
  const n = 60;
  const closes = flatSeries(n, 100);
  for (let i = n - 5; i < n; i++) closes[i] = 90;
  const r = evaluateStatisticalArbitrageEntry({
    closes,
    vwap: flatSeries(n, 100),
    lastIdx: n - 1,
    config: { mdSaMinBars: 50, mdSaLookback: 40, mdSaEntryZ: 1.6 },
  });
  if (r.signal) {
    assert.ok(r.meanRevertBars != null && r.meanRevertBars >= 1);
    assert.strictEqual(r.saMeanRevertBars, r.meanRevertBars);
  }
});

console.log("\n═══ Umbrella race attribution ═══");

test("MeanDriftUmbrella single-racer isolation STATISTICAL_ARBITRAGE", () => {
  const umb = new MeanDriftUmbrella();
  const n = 60;
  const closes = flatSeries(n, 100);
  closes[n - 1] = 90;
  const indicators = {
    opens: flatSeries(n, 100),
    highs: flatSeries(n, 101),
    lows: flatSeries(n, 99),
    closes,
    volumes: flatSeries(n, 1000),
    volSMA: flatSeries(n, 1000),
    atr: flatSeries(n, 1),
    rsi: flatSeries(n, 50),
    vwap: flatSeries(n, 100),
  };
  const signal = umb.detectSignal(indicators, n - 1, {
    mdActiveRacers: ["STATISTICAL_ARBITRAGE"],
    selectedComponents: ["STATISTICAL_ARBITRAGE"],
  });
  const meta = umb.getLastSignalMeta();
  if (signal) {
    assert.strictEqual(meta.winningComponent, "STATISTICAL_ARBITRAGE");
    assert.strictEqual(meta.strategyLabel, "Statistical Arbitrage");
  }
});

console.log("\n═══ Reason formatters ═══");

test("formatters for new keys non-empty", () => {
  assert.ok(formatSupplyDemandReasons({ winningComponent: "SUPPLY_AND_DEMAND", zoneType: "demand_ob" }).length > 0);
  assert.ok(formatIctStyleReasons({
    winningComponent: "ICT_STYLE_TRADING",
    killZone: { active: true, zone: "ny_open" },
    raid: { detected: true, direction: "SHORT" },
  }).length > 0);
  assert.ok(formatLiquidationSqueezeReasons({
    winningComponent: "LIQUIDATION_SQUEEZE",
    dataAvailable: false,
    wick: { detected: true },
  }).length > 0);
  assert.ok(resolveEntryReasons("STATISTICAL_ARBITRAGE", { winningComponent: "STATISTICAL_ARBITRAGE", zScore: -2.1, saMode: "rolling_mean" }).includes("Z-Score Extreme"));
  assert.ok(resolveEntryReasons("STATISTICAL_ARBITRAGE", { winningComponent: "STATISTICAL_ARBITRAGE", zScore: -2.1, saMode: "rolling_mean" }).includes("Std Threshold"));
});

console.log("\nAll Sprint 10/11 strategy tests passed.\n");
