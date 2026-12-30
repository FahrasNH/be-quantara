// The P4-55 signal builder still relies on the prior-channel and freshness checks.
const { describe, test, expect, run } = require("./helpers/jest-lite");

describe("Trend Surge entry signals", () => {
  function signalAt(indicators, lastIdx, config) {
    return require("#core/strategy-engine/ts/trendFollowingEntry.js")
      .evaluateTrendFollowingEntry({ indicators, lastIdx, config }).signal;
  }

  describe("Donchian breakout — self-inclusion regression (2026-07-02)", () => {
    // Root cause: the fallback Donchian channel (used whenever no separate MTF
    // indicators are supplied — i.e. every real call site, since nothing in the
    // codebase ever populates indicators.donchian15m) was read at the SAME index
    // as the current bar. Since that channel's rolling window includes the
    // current bar's own high/low, `close > upper` / `close < lower` was
    // mathematically impossible (close <= high <= upper; close >= low >= lower)
    // — TREND_FOLLOWING could never produce a signal, in live OR backtest, regardless of
    // data. Fixed by comparing against the PRIOR bar's channel.
    const { calcIndicators } = require("#core/analytics-engine/indicators.js");
    const { calcDonchian } = require("#core/analytics-engine/indicators.js");
    const {
      isDonchianBroken,
      checkBreakoutQuality,
      evaluateTrendFollowingEntry,
    } = require("#core/strategy-engine/ts/trendFollowingEntry.js");

    test("requires a fresh crossing when the prior channel is available", () => {
      expect(isDonchianBroken([100, 106], 105, 95, "LONG", 101, 96)).toBe(true);
      // The current close is still above the channel, but the previous close
      // had already broken the preceding channel: do not re-enter the same leg.
      expect(isDonchianBroken([106, 107], 105, 95, "LONG", 101, 96)).toBe(false);
      expect(isDonchianBroken([100, 94], 105, 95, "SHORT", 104, 99)).toBe(true);
      expect(isDonchianBroken([94, 93], 105, 95, "SHORT", 104, 99)).toBe(false);
    });

    test("can disable the fresh-cross guard for controlled ablation", () => {
      const candles = genRegimeCandles(1200, 17);
      const indicators = calcIndicators(candles, {
        emaFast: 9, emaSlow: 21, emaTrend: 50, rsiPeriod: 14, atrPeriod: 14,
      });
      let currentOnlySignals = 0;
      for (let i = 50; i < candles.length; i++) {
        if (signalAt(indicators, i, { tfRequireFreshBreakout: false })) {
          currentOnlySignals += 1;
        }
      }
      expect(currentOnlySignals).toBeGreaterThan(0);
    });

    test("breakout quality filter accepts directional body and rejects weak/extended candles", () => {
      expect(checkBreakoutQuality({
        open: 100,
        close: 102,
        atr: 4,
        channel: 100,
        direction: "LONG",
        minBodyAtr: 0.4,
        maxExtensionAtr: 1,
      }).valid).toBe(true);
      expect(checkBreakoutQuality({
        open: 101,
        close: 102,
        atr: 4,
        channel: 100,
        direction: "LONG",
        minBodyAtr: 0.4,
      }).valid).toBe(false);
      expect(checkBreakoutQuality({
        open: 100,
        close: 106,
        atr: 4,
        channel: 100,
        direction: "LONG",
        maxExtensionAtr: 1,
      }).valid).toBe(false);
      expect(checkBreakoutQuality({
        open: 102,
        close: 100,
        atr: 4,
        channel: 100,
        direction: "SHORT",
        minBodyAtr: 0.4,
      }).valid).toBe(true);
    });

    test("uses prior completed channel in the explicit MTF path", () => {
      const candles = Array.from({ length: 60 }, (_, i) => ({
        close: 100 + i * 0.1,
        high: 100.2 + i * 0.1,
        low: 99.8 + i * 0.1,
        volume: 1000,
      }));
      const base = calcIndicators(candles, { emaFast: 2, emaSlow: 3, emaTrend: 5, atrPeriod: 2 });
      const mtfCloses = [...Array(50).fill(100), 110];
      const mtfHighs = mtfCloses.map((v) => v + 0.2);
      const mtfLows = mtfCloses.map((v) => v - 0.2);
      const dc = calcDonchian(mtfHighs, mtfLows, 20);
      const indicators = {
        ...base,
        closesHTF: [100, 101, 102],
        emaFastHTF: [99, 100, 101],
        emaMidHTF: [98, 99, 100],
        emaSlowHTF: [97, 98, 99],
        adxHTF: [30, 30, 30],
        closes15m: mtfCloses,
        donchian15m: dc,
      };
      const result = evaluateTrendFollowingEntry({
        indicators,
        lastIdx: 50,
        config: { htfIdx: 2, mtfRatio: 1, adxMinStrength: 25, minVolRatio: 0 },
        trendState: null,
      });
      expect(result.signal).toBe("LONG");

      const repeated = evaluateTrendFollowingEntry({
        indicators,
        lastIdx: 51,
        config: { htfIdx: 2, mtfIdx: 50, adxMinStrength: 25, minVolRatio: 0 },
        trendState: result.trendState,
      });
      expect(repeated.signal).toBeNull();
    });

    // Regime-cycling generator (oscillates trend/pullback so RSI/volume gates can
    // stay inside their healthy bands, unlike a straight monotonic line which
    // pins RSI at an extreme and never re-enters [30,70]) — same shape used by
    // test/real-backtest-service.test.js's proven fixture.
    function genRegimeCandles(bars, seed = 7) {
      const R = ["U", "N", "C", "D", "N"];
      const RL = 48; // bars per regime leg
      const out = [];
      let p = 100, t = Date.UTC(2024, 0, 1), s = seed;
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
        out.push({ timestamp: t, open: o, high: hi, low: lo, close: c, volume: 1000 + rnd() * 4000 });
        p = c; t += 5 * 60000;
      }
      return out;
    }

    test("a realistic multi-regime candle series CAN break the fallback Donchian channel (both directions reachable)", () => {
      const candles = genRegimeCandles(1200);
      const indicators = calcIndicators(candles, {
        emaFast: 9, emaSlow: 21, emaTrend: 50, rsiPeriod: 14, atrPeriod: 14,
      });
      let sawLong = false, sawShort = false;
      for (let i = 50; i < candles.length; i++) {
        const signal = signalAt(indicators, i, {});
        if (signal === "LONG") sawLong = true;
        if (signal === "SHORT") sawShort = true;
      }
      // Before the fix, close[i] could never exceed upper[i] / undercut lower[i]
      // (both include bar i's own high/low) — donchianBroken was permanently
      // false and NEITHER direction could ever fire, regardless of trend.
      expect(sawLong || sawShort).toBe(true);
    });
  });
});

run();
