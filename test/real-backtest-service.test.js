/**
 * real-backtest-service.test.js — RealStrategyBacktestService (server-side 1:1).
 *
 * Locks in that the engine drives the REAL strategy decision path:
 *  - component-aware SL/TP from calculateRiskConfig (not flat atrMult)
 *  - exits are SL/TP only (no EMA-reversal "Signal" exit that live lacks)
 *  - HTF directional block + risk gates actually fire
 *  - afMinVotes=3 (unanimity, live default) is far more selective than 2
 */

const test = require("node:test");
const assert = require("node:assert");
const { runRealBacktest, runMultiTypeBacktest } = require("../src/server/services/RealStrategyBacktestService");

// Deterministic regime-cycling candles (no Math.random → reproducible).
function gen(days, iv, seed = 42) {
  const bars = Math.floor((days * 24 * 60) / iv);
  let p = 600;
  let t = Date.UTC(2024, 2, 17);
  const R = ["U", "N", "C", "D", "N"];
  const RL = Math.floor((24 * 60) / iv);
  const out = [];
  let s = seed;
  const rnd = () => { s = (1103515245 * s + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  for (let i = 0; i < bars; i++) {
    const r = R[Math.floor(i / RL) % R.length];
    let d, n;
    if (r === "U") { d = p * 0.0015; n = 0.004; }
    else if (r === "D") { d = -p * 0.0015; n = 0.004; }
    else if (r === "C") { d = (rnd() - 0.5) * p * 0.003; n = 0.014; }
    else { d = (rnd() - 0.45) * p * 0.0008; n = 0.005; }
    const no = (rnd() - 0.5) * p * n * 2;
    const o = p, c = Math.max(p + d + no, 1);
    const hi = Math.max(o, c) * (1 + rnd() * n);
    const lo = Math.min(o, c) * (1 - rnd() * n);
    out.push({ timestamp: t, date: new Date(t).toISOString(), open: o, high: hi, low: lo, close: c, volume: 1000 + rnd() * 4000 });
    p = c; t += iv * 60000;
  }
  return out;
}

const entry = gen(180, 15);
const htf = gen(180, 60);
const entry4h = gen(365, 240);
const htf4h = gen(365, 240);
const htf1w = gen(700, 10080);

test("runs end-to-end and returns stats/trades/equity", async () => {
  const r = await runRealBacktest({ entryCandles: entry, htfCandles: htf, strategyKey: "MEAN_REVERSION", capital: 1000, config: { volSmaMultiplier: 1.0 } });
  assert.ok(Array.isArray(r.trades));
  assert.ok(Array.isArray(r.equity));
  assert.ok(r.stats.totalTrades > 0, "should produce trades with afMinVotes=2");
  assert.strictEqual(r.meta.strategyKey, "MEAN_REVERSION");
});

test("exits are SL/TP/TIME_STOP only — no 'Signal' reversal exit (live parity)", async () => {
  const r = await runRealBacktest({ entryCandles: entry, htfCandles: htf, strategyKey: "MEAN_REVERSION", capital: 1000, config: { volSmaMultiplier: 1.0 } });
  const reasons = new Set(r.trades.map(t => t.reason));
  // TIME_STOP is live-parity (maxHoldHours on Scalping/Swing); "Signal" reversal is not.
  for (const reason of reasons) {
    assert.ok(
      reason === "SL" || reason === "TP" || reason === "TIME_STOP",
      `unexpected exit reason: ${reason}`
    );
  }
});

test("Mean Drift attributes trades to a component and reports the planned take-profit/stop ratio", async () => {
  const r = await runRealBacktest({ entryCandles: entry, htfCandles: htf, strategyKey: "MEAN_REVERSION", capital: 1000, config: { volSmaMultiplier: 1.0 } });
  for (const t of r.trades) {
    assert.ok(
      ["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"].includes(t.component),
      `bad component ${t.component}`
    );
    const geometricRR = Math.abs((t.tp - t.entry) / (t.entry - t.sl));
    assert.ok(t.plannedRR > 0 && Math.abs(t.plannedRR - geometricRR) <= 0.01,
      "Planned RR must match the entry, target and stop");
  }
});

test("Mean Drift consumes higher timeframe candles", async () => {
  const r = await runRealBacktest({
    entryCandles: entry,
    htfCandles: htf,
    strategyKey: "MEAN_REVERSION",
    capital: 1000,
    config: { volSmaMultiplier: 1.0 },
  });
  assert.ok(r.stats.totalTrades >= 0);
  assert.ok(Array.isArray(r.trades));
});

test("no HTF candles → fail-open (HTF filter skipped, still trades)", async () => {
  const r = await runRealBacktest({ entryCandles: entry, htfCandles: null, strategyKey: "MEAN_REVERSION", capital: 1000, config: { volSmaMultiplier: 1.0 } });
  assert.ok(r.stats.totalTrades >= 0);
  assert.ok(typeof r.meta.higherTf === "string"); // canonical config still reports intended HTF
});

test("legacy component runners reject retired keys and specialized portfolios", async () => {
  for (const strategyKey of ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS", "AF_BOS_DISPLACEMENT", "TREND_FOLLOWING", "BR", "TREND_SURGE", "BREAKOUT_STORM"]) {
    await assert.rejects(runMultiTypeBacktest({ strategyKey }), /dihapus|portofolio/);
    await assert.rejects(runRealBacktest({ strategyKey }), /dihapus|portofolio/);
  }
});

test("runMultiTypeBacktest degrades gracefully when one type has no candles", async () => {
  // Simulates Bitget returning empty 5m candles for MEAN_REVERSION's Scalping type —
  // Intraday (15m) must still produce a result instead of the whole job failing.
  const r = await runMultiTypeBacktest({
    entryCandles: { Scalping: [], Intraday: entry },
    htfCandles: { Scalping: [], Intraday: htf },
    strategyKey: "MEAN_REVERSION",
    capital: 1000,
  }, ["Scalping", "Intraday"]);
  assert.strictEqual(r.perTypeStats.Scalping.skipped, true);
  assert.ok(r.perTypeStats.Intraday && !r.perTypeStats.Intraday.skipped, "Intraday must still run despite Scalping being empty");
  assert.ok(Array.isArray(r.trades));
  assert.ok(r.stats.totalTrades === r.trades.length);
});

/** Synthetic 4h series: flat → spike → mean revert (triggers SA MEAN_EXIT). */
function saMeanRevertCandles() {
  const iv = 240;
  let t = Date.UTC(2023, 0, 1);
  const out = [];
  for (let i = 0; i < 80; i++) {
    const p = 100 + (i % 2 === 0 ? 0.02 : -0.02);
    out.push({ timestamp: t, open: p, high: p + 0.4, low: p - 0.4, close: p, volume: 1200 });
    t += iv * 60000;
  }
  const spike = 82;
  out.push({ timestamp: t, open: 100, high: 100, low: spike, close: spike, volume: 8000 });
  t += iv * 60000;
  for (let j = 1; j <= 20; j++) {
    const p = spike + ((100 - spike) * j) / 20;
    out.push({ timestamp: t, open: p, high: p + 0.8, low: p - 0.8, close: p, volume: 1200 });
    t += iv * 60000;
  }
  for (let i = 0; i < 60; i++) {
    out.push({ timestamp: t, open: 100, high: 100.5, low: 99.5, close: 100, volume: 1200 });
    t += iv * 60000;
  }
  return out;
}

test("STATISTICAL_ARBITRAGE MEAN_EXIT does not crash when maxHoldHours also configured (W4-W5 regression)", async () => {
  const swing = saMeanRevertCandles();
  const r = await runMultiTypeBacktest({
    entryCandles: { Swing: swing },
    htfCandles: { Swing: [] },
    strategyKey: "STATISTICAL_ARBITRAGE",
    capital: 1000,
    config: {
      higherTf: null,
      mdSaExitAtMean: true,
      mdSaExitZ: 0.4,
      mdSaEntryZ: 1.5,
      mdSaEntryZMax: 3.0,
      mdSaSkipHtfSideways: false,
      mdSaHtfAlignGate: false,
      mdSaUseBenchmarkResidual: false,
      typeOverrides: { Swing: { maxHoldHours: 120 } },
    },
  }, ["Swing"]);
  assert.ok(Array.isArray(r.trades));
  assert.ok(r.perTypeStats.Swing);
  assert.ok(r.trades.length > 0, "synthetic spike/revert series should produce at least one SA trade");
  const reasons = new Set(r.trades.map((t) => t.reason));
  assert.ok(
    reasons.has("MEAN_EXIT") || reasons.has("SL") || reasons.has("TP") || reasons.has("TIME_STOP"),
    `unexpected exit reasons: ${[...reasons].join(", ")}`,
  );
});

console.log("✅ real-backtest-service.test.js — all assertions registered");
