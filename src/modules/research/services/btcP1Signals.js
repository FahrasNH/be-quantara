"use strict";

const { calcIndicators, calcDonchian } = require("../../../core/analytics-engine/indicators");
const { computeDailyTrendStrength } = require("../../../core/signal-engine/dailyRegimeGate");
const { buildTrendFollowingMtfContext } = require("../../../core/strategy-engine/ts/trendFollowingMtf");
const { computeWeeklyIndicators } = require("../../../core/strategy-engine/ts/swingBtcProfileAdapter");
const { evaluateTrendFollowingEntry, freshTrendState } = require("../../../core/strategy-engine/ts/trendFollowingEntry");
const { planP1, INTRADAY, P1, M15 } = require("../../../core/strategy-engine/ts/btcP1");

const DAY = 86400000;
const H4 = 16 * M15;
const WEEK = DAY * 7;

// Build only complete Monday-to-Sunday UTC bars. A short first week or
// incomplete trailing week must not be used as a seven-day observation.
function completeWeeks(days) {
  const weeks = [];
  for (let i = 0; i + 6 < days.length; i++) {
    const first = days[i];
    if (new Date(first.timestamp).getUTCDay() !== 1) continue;
    const week = days.slice(i, i + 7);
    if (week.some((d, j) => d.timestamp !== first.timestamp + j * DAY)) continue;
    weeks.push({
      timestamp: first.timestamp, open: first.open, close: week[6].close,
      high: Math.max(...week.map(d => d.high)), low: Math.min(...week.map(d => d.low)),
      volume: week.reduce((sum, d) => sum + d.volume, 0),
    });
  }
  return weeks;
}

function buildSignals({ m15, h4, daily, intradayBreakoutQuality = null }) {
  const strengths = computeDailyTrendStrength({
    high: daily.map(c => c.high), low: daily.map(c => c.low), close: daily.map(c => c.close),
  });
  const dayIndex = new Map(daily.map((d, i) => [d.timestamp, i]));
  const signals = [];
  function collect(leg, candles, higher, trendMs, entryInterval, mtfInterval, adxMinStrength) {
    if (higher.length < 50 || candles.length < 52) return;
    const intraday = leg === "Intraday";
    const barMs = intraday ? M15 : H4;
    const trend = computeWeeklyIndicators(higher);
    const mtf = buildTrendFollowingMtfContext(candles, { entryInterval, mtfInterval });
    const indicators = calcIndicators(candles, { withMACD: false });
    Object.assign(indicators, {
      closesHTF: trend.closes, emaFastHTF: trend.ema9, emaMidHTF: trend.ema21,
      emaSlowHTF: trend.ema50, adxHTF: trend.adx,
      closes15m: mtf.candles.map(c => c.close), opens15m: mtf.candles.map(c => c.open),
      donchian15m: calcDonchian(mtf.candles.map(c => c.high), mtf.candles.map(c => c.low), P1.donchianPeriod),
    });
    let j = -1;
    for (let i = 50; i < candles.length; i++) {
      const bar = candles[i];
      // Match the engine's closed higher timeframe at entry-bar open.
      while (j + 1 < higher.length && higher[j + 1].timestamp + trendMs <= bar.timestamp) j++;
      if (j < 49 || higher[j].timestamp + 2 * trendMs <= bar.timestamp || !Number.isFinite(trend.adx[j])) continue;
      const mtfIdx = mtf.indexByEntry[i];
      const decision = bar.timestamp + barMs;
      if (mtfIdx < 21 || mtf.candles[mtfIdx].timestamp + mtf.mtfIntervalMs > decision) continue;
      if (bar.timestamp - candles[i - 21].timestamp !== 21 * barMs || bar.timestamp % barMs !== 0) continue;
      const day = dayIndex.get(Math.floor(bar.timestamp / DAY) * DAY - DAY);
      if (day == null || day < 20) continue;
      // An hourly breakout may remain visible for four 15m decisions. Each
      // book decides whether it has consumed it, based on its own position.
      const trendState = freshTrendState();
      const entryConfig = {
        tradeType: leg,
        htfIdx: j,
        mtfIdx,
        adxMinStrength,
        minVolRatio: P1.minVolRatio,
        tfRequireFreshBreakout: true,
      };
      if (intraday && intradayBreakoutQuality) {
        entryConfig.tfMinBreakoutBodyAtr = intradayBreakoutQuality.minBodyAtr;
        entryConfig.tfMaxBreakoutExtensionAtr = intradayBreakoutQuality.maxExtensionAtr;
      }
      const { signal, entryChecklist } = evaluateTrendFollowingEntry({
        indicators, lastIdx: i, trendState,
        config: entryConfig,
      });
      if (!trendState.lastDonchianBreakoutKey) continue;
      const breakoutKey = leg + ":" + trendState.lastDonchianBreakoutKey;
      const candidate = {
        leg, decision, breakoutKey, side: signal, close: bar.close, atr: indicators.atr[i], rsi: indicators.rsi[i],
        strength: strengths[day], adx: trend.adx[j], volumeRatio: bar.volume / indicators.volSMA[i],
        htfClosedAt: higher[j].timestamp + trendMs, dayClosedAt: daily[day].timestamp + DAY,
        breakoutClosedAt: mtf.candles[mtfIdx].timestamp + mtf.mtfIntervalMs,
        ...(intradayBreakoutQuality ? {
          breakoutBodyAtr: entryChecklist?.breakoutBodyAtr ?? null,
          breakoutExtensionAtr: entryChecklist?.breakoutExtensionAtr ?? null,
        } : {}),
      };
      if (planP1(candidate)) signals.push(candidate);
      // The engine consumes a fresh breakout before checking volume/ATR,
      // even if it produces no order. Keep that event for flat books only.
      else if (intraday) signals.push({ leg, decision, breakoutKey, unavailable: true });
    }
  }
  collect("Swing", h4, completeWeeks(daily), WEEK, "4h", "4h", P1.weeklyAdxMin);
  collect("Intraday", m15, h4, H4, "15m", "1h", INTRADAY.adxMin);
  // Stable sorting gives Swing priority for simultaneous decisions.
  return signals.sort((a, b) => a.decision - b.decision);
}

module.exports = { buildSignals, completeWeeks, DAY, H4 };
