"use strict";

const {
  inversePnlBtc,
  inverseFeeBtc,
  inverseUnitRiskBtc,
  portfolioQuantityUsd,
} = require("../../execution-engine/coinMargin");

const KEY = "AF_BOS_DISPLACEMENT";
const LABEL = "Adaptive Fusion · BOS + Displacement";
const HOUR = 60 * 60 * 1000;
const FOUR_HOURS = 4 * HOUR;
const DAY = 24 * HOUR;
const PROFILE_ID = "AF-BOS-D1-H4-R1";
const PROFILE = Object.freeze({
  risk: 0.02,
  maxNotional: 0.75,
  stopAtr: 1.5,
  displacementAtr: 0.5,
  structureBufferAtr: 0.25,
  dailyExitDays: 10,
  spotFee: 0.001,
  perpFee: 0.0004,
  entrySlippage: 0.0002,
  exitSlippage: 0.0005,
  shortFundingRiskBuffer: 0.0009,
});

function iso(timestamp) {
  return new Date(timestamp).toISOString();
}

function assertNotCancelled(job) {
  if (job?.aborted || job?.abortController?.signal?.aborted) {
    throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
  }
}

function ema(values, period) {
  const out = Array(values.length).fill(null);
  if (values.length < period) return out;
  const alpha = 2 / (period + 1);
  let value = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  out[period - 1] = value;
  for (let i = period; i < values.length; i++) {
    value = values[i] * alpha + value * (1 - alpha);
    out[i] = value;
  }
  return out;
}

function wilderAtr(bars, period = 14) {
  const tr = [];
  const out = Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const previousClose = i ? bars[i - 1].close : bars[i].close;
    tr.push(Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - previousClose),
      Math.abs(bars[i].low - previousClose),
    ));
  }
  if (bars.length < period) return out;
  let value = tr.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  out[period - 1] = value;
  for (let i = period; i < tr.length; i++) {
    value = (value * (period - 1) + tr[i]) / period;
    out[i] = value;
  }
  return out;
}

function candleIsUsable(candle, interval) {
  return Number.isSafeInteger(candle?.timestamp) && candle.filled !== true &&
    candle.timestamp % interval === 0 &&
    [candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite) &&
    candle.low > 0 && candle.low <= Math.min(candle.open, candle.close) &&
    candle.high >= Math.max(candle.open, candle.close) && candle.volume > 0;
}

function buildDailyExits(daily, fast, slow) {
  const exits = new Map();
  for (let i = PROFILE.dailyExitDays; i < daily.length; i++) {
    const previous = daily.slice(i - PROFILE.dailyExitDays, i);
    if (!candleIsUsable(daily[i], DAY) || previous.some(row => !candleIsUsable(row, DAY))) continue;
    const low = Math.min(...previous.map(row => row.low));
    const high = Math.max(...previous.map(row => row.high));
    const candle = daily[i];
    const timestamp = candle.timestamp + DAY;
    exits.set(timestamp, {
      long: candle.close < low || (fast[i] != null && slow[i] != null && fast[i] < slow[i]),
      short: candle.close > high || (fast[i] != null && slow[i] != null && fast[i] > slow[i]),
    });
  }
  return exits;
}

function buildEntrySignals({ daily, fourHours, atr, dailyFast, dailySlow, from, until }) {
  const signals = new Map();
  let dailyIndex = -1;
  for (let i = 2; i < fourHours.length; i++) {
    const candle = fourHours[i];
    const signalTime = candle.timestamp + FOUR_HOURS;
    if (signalTime < from || signalTime >= until || !candleIsUsable(candle, FOUR_HOURS)) continue;
    while (dailyIndex + 1 < daily.length && daily[dailyIndex + 1].timestamp + DAY <= signalTime) dailyIndex++;
    if (dailyIndex < 0 || dailyIndex >= daily.length || daily[dailyIndex].filled || atr[i - 1] == null) continue;
    if (fourHours.slice(i - 14, i).some(row => !candleIsUsable(row, FOUR_HOURS))) continue;
    const contextClose = daily[dailyIndex].close;
    const fast = dailyFast[dailyIndex];
    const slow = dailySlow[dailyIndex];
    if (fast == null || slow == null) continue;

    const prior = fourHours.slice(i - 2, i);
    const priorHigh = Math.max(prior[0].high, prior[1].high);
    const priorLow = Math.min(prior[0].low, prior[1].low);
    const range = atr[i - 1];
    const body = candle.close - candle.open;
    const direction = contextClose > slow && fast > slow && candle.close > priorHigh && body >= PROFILE.displacementAtr * range
      ? "LONG"
      : contextClose < slow && fast < slow && candle.close < priorLow && -body >= PROFILE.displacementAtr * range
        ? "SHORT"
        : null;
    if (!direction) continue;
    const entryTime = signalTime;
    if (!signals.has(entryTime)) signals.set(entryTime, []);
    signals.get(entryTime).push({ direction, signal: candle, atr: range, signalTime, dailyRegime: direction === "LONG" ? "bullish" : "bearish" });
  }
  return signals;
}

function calculateStats(trades, equity, initialCapital, precision = 2) {
  const wins = trades.filter(row => row.pnl > 0);
  const losses = trades.filter(row => row.pnl < 0);
  const grossWin = wins.reduce((sum, row) => sum + row.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, row) => sum + row.pnl, 0));
  const values = equity.map(row => row.value);
  let peak = initialCapital;
  let maxDrawdown = 0;
  for (const value of values) {
    peak = Math.max(peak, value);
    if (peak > 0) maxDrawdown = Math.max(maxDrawdown, (peak - value) / peak);
  }
  const returns = values.slice(1).map((value, index) => values[index] > 0 ? value / values[index] - 1 : 0);
  const mean = returns.length ? returns.reduce((sum, value) => sum + value, 0) / returns.length : 0;
  const std = returns.length > 1
    ? Math.sqrt(returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1))
    : 0;
  const finalCapital = values.at(-1) ?? initialCapital;
  const avgWin = wins.length ? grossWin / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;
  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length * 100).toFixed(1) : "0.0",
    totalReturn: ((finalCapital - initialCapital) / initialCapital * 100).toFixed(2),
    initialCapital: initialCapital.toFixed(precision),
    finalCapital: finalCapital.toFixed(precision),
    profitFactor: grossLoss ? (grossWin / grossLoss).toFixed(2) : (grossWin ? "Inf" : "0.00"),
    avgWin: avgWin.toFixed(precision),
    avgLoss: avgLoss.toFixed(precision),
    riskReward: avgLoss ? (avgWin / avgLoss).toFixed(2) : "0.00",
    maxDrawdown: (maxDrawdown * 100).toFixed(2),
    sharpe: std ? (Math.sqrt(365.25) * mean / std).toFixed(2) : "0.00",
    totalFees: trades.reduce((sum, row) => sum + (row.fee || 0), 0).toFixed(precision),
    totalFunding: trades.reduce((sum, row) => sum + (row.funding || 0), 0).toFixed(precision),
  };
}

function markEquity(cash, position, spot, perp, timestamp, equity, state, marginModel = "linear") {
  if (timestamp % DAY !== 23 * HOUR) return;
  let value = cash;
  if (position) {
    const candle = position.side === "LONG" ? spot : perp;
    if (candle) {
      const price = candle.close;
      const gross = marginModel === "coin_m"
        ? inversePnlBtc(position.side, position.entry, price, position.qty)
        : (position.side === "LONG"
          ? (price - position.entry) * position.qty
          : (position.entry - price) * position.qty);
      const exitFee = marginModel === "coin_m"
        ? inverseFeeBtc(price, position.qty, position.exitFeeRate)
        : Math.abs(price * position.qty) * position.exitFeeRate;
      value += gross + position.funding - exitFee;
    }
  }
  state.peak = Math.max(state.peak, value);
  equity.push({ date: iso(timestamp + HOUR), value, drawdown: state.peak > 0 ? (state.peak - value) / state.peak : 0 });
}

function simulate({ daily, fourHours, spotHours, perpHours, funding, from, until, capital, enableFees, enableSlippage, job,
  resume = null, paper = false, allowEntry = true, marginModel = "linear" }) {
  const coinM = marginModel === "coin_m";
  const dailyFast = ema(daily.map(row => row.close), 20);
  const dailySlow = ema(daily.map(row => row.close), 100);
  const atr = wilderAtr(fourHours, 14);
  const dailyExits = buildDailyExits(daily, dailyFast, dailySlow);
  const signals = buildEntrySignals({ daily, fourHours, atr, dailyFast, dailySlow, from, until });
  const perpByTime = new Map(perpHours.map(row => [row.timestamp, row]));
  const fundingByTime = new Map();
  for (const event of funding || []) {
    const at = Math.floor(event.timestamp / HOUR) * HOUR;
    if (!fundingByTime.has(at)) fundingByTime.set(at, []);
    fundingByTime.get(at).push(event);
  }

  const fees = enableFees ? PROFILE : { spotFee: 0, perpFee: 0, shortFundingRiskBuffer: 0 };
  const entrySlip = enableSlippage ? PROFILE.entrySlippage : 0;
  const exitSlip = enableSlippage ? PROFILE.exitSlippage : 0;
  const state = resume && typeof resume === "object"
    ? structuredClone(resume)
    : { cash: capital, position: null, peak: capital };
  let cash = Number.isFinite(state.cash) ? state.cash : capital;
  let position = state.position && typeof state.position === "object" ? structuredClone(state.position) : null;
  const trades = [];
  const equity = paper ? [] : [{ date: iso(from), value: capital }];
  state.peak = Number.isFinite(state.peak) && state.peak > 0 ? state.peak : capital;
  const startedAt = spotHours.find(row => row.timestamp >= from)?.timestamp;
  if (!Number.isSafeInteger(startedAt)) throw new Error("Candle spot BTCUSDT tidak tersedia pada rentang yang dipilih.");

  function closePosition(rawExit, timestamp, reason, marketOpen = false) {
    if (!position) return;
    const pos = position;
    const slipPrice = pos.side === "LONG" ? rawExit * (1 - exitSlip) : rawExit * (1 + exitSlip);
    const gross = coinM
      ? inversePnlBtc(pos.side, pos.entry, slipPrice, pos.qty)
      : (pos.side === "LONG" ? (slipPrice - pos.entry) * pos.qty : (pos.entry - slipPrice) * pos.qty);
    const exitFee = coinM
      ? inverseFeeBtc(slipPrice, pos.qty, pos.exitFeeRate)
      : Math.abs(slipPrice * pos.qty) * pos.exitFeeRate;
    const pnl = gross + pos.funding - exitFee - pos.entryFee;
    cash += gross + pos.funding - exitFee;
    trades.push({
      date: iso(timestamp), openTime: iso(pos.openTime), closeTime: iso(timestamp),
      strategy: LABEL, strategyKey: KEY, strategyLabel: LABEL, winningComponent: KEY,
      component: "BOS + displacement", instrument: coinM ? "coin_m_perpetual" : (pos.side === "LONG" ? "spot" : "linear_perpetual"),
      side: pos.side === "LONG" ? "LONG" : "SHORT", entry: pos.entry, exit: slipPrice,
      sl: pos.stop, size: pos.qty, sizeUnit: coinM ? "USD" : "base",
      marginUnit: coinM ? "BTC" : "USDT", marginModel,
      pnlCurrency: coinM ? "BTC" : "USDT", grossPnl: gross, fee: pos.entryFee + exitFee,
      funding: pos.funding, fundingCost: -pos.funding, pnl,
      pnlPct: pos.capitalBefore > 0 ? pnl / pos.capitalBefore * 100 : 0,
      result: pnl > 0 ? "win" : "loss", reason, exitReason: reason,
      riskBudget: pos.riskBudget, atr: pos.atr, dailyRegime: pos.dailyRegime,
      barsHeld: Math.max(1, Math.floor((timestamp - pos.openTime) / HOUR)), marketOpenExit: marketOpen,
      balance: cash,
    });
    position = null;
  }

  for (const spot of spotHours) {
    const timestamp = spot.timestamp;
    if (timestamp < from || timestamp >= until) continue;
    assertNotCancelled(job);
    const perp = perpByTime.get(timestamp) || null;
    for (const event of fundingByTime.get(timestamp) || []) {
      if (!enableFees || !position || (!coinM && position.side !== "SHORT")) continue;
      const mark = Number(event.markPrice) || Number(perp?.open) || position.entry;
      const notional = coinM ? position.qty / mark : position.qty * mark;
      position.funding += (position.side === "SHORT" ? 1 : -1) * notional * Number(event.fundingRate || 0);
      position.fundingEvents++;
    }

    let closedThisHour = false;
    if (position) {
      const market = position.side === "LONG" ? spot : perp;
      if (market) {
        const gap = position.side === "LONG" ? market.open <= position.stop : market.open >= position.stop;
        const hit = position.side === "LONG" ? market.low <= position.stop : market.high >= position.stop;
        // Decisions already known at the open precede any later intrabar wick.
        if (gap) {
          closePosition(market.open, timestamp, "ATR/structure stop", true);
        } else if (dailyExits.get(timestamp)?.[position.side === "LONG" ? "long" : "short"]) {
          closePosition(market.open, timestamp, "Daily structure / EMA exit", true);
        } else if (hit) {
          closePosition(position.stop, timestamp, "ATR/structure stop");
        }
        closedThisHour = !position;
      }
    }

    if (allowEntry && !position && !closedThisHour) {
      const signal = signals.get(timestamp)?.[0];
      const instrument = signal?.direction === "LONG" ? spot : perp;
      if (signal && instrument && candleIsUsable(spot, HOUR) && (signal.direction === "LONG" || candleIsUsable(instrument, HOUR))) {
        const adverseGap = signal.direction === "LONG" ? spot.open < signal.signal.low : spot.open > signal.signal.high;
        if (!adverseGap) {
          const side = signal.direction;
          const rawEntry = instrument.open;
          const entry = side === "LONG" ? rawEntry * (1 + entrySlip) : rawEntry * (1 - entrySlip);
          const priceRatio = side === "SHORT" ? rawEntry / spot.open : 1;
          const distance = Math.max(PROFILE.stopAtr * signal.atr, Math.abs(spot.open - (side === "LONG" ? signal.signal.low : signal.signal.high)) + PROFILE.structureBufferAtr * signal.atr) * priceRatio;
          const stop = side === "LONG" ? spot.open - distance : rawEntry + distance;
          const entryFeeRate = side === "LONG" && !coinM ? fees.spotFee : fees.perpFee;
          const exitFeeRate = entryFeeRate;
          const unitRisk = coinM
            ? inverseUnitRiskBtc(entry, stop)
              + entryFeeRate / entry + exitFeeRate / stop
              + (side === "SHORT" ? fees.shortFundingRiskBuffer / entry : 0)
            : distance + entry * entryFeeRate + stop * exitFeeRate + entry * entrySlip + stop * exitSlip +
              (side === "SHORT" ? entry * fees.shortFundingRiskBuffer : 0);
          const currentEquity = cash;
          const drawdown = state.peak > 0 ? Math.max(0, 1 - currentEquity / state.peak) : 0;
          const riskBudget = PROFILE.risk * Math.max(0.5, Math.min(1, 1 - (drawdown - 0.12) / 0.30));
          const requestedQty = Math.min(
            currentEquity * riskBudget / unitRisk,
            coinM ? PROFILE.maxNotional * currentEquity * entry : PROFILE.maxNotional * currentEquity / entry,
          );
          const qtyStep = side === "LONG" ? 100_000 : 1_000;
          const qty = coinM ? portfolioQuantityUsd(requestedQty) : Math.floor(requestedQty * qtyStep) / qtyStep;
          if (Number.isFinite(qty) && qty > 0 && (coinM || qty * entry >= (side === "LONG" ? 10 : 100))) {
            const entryFee = coinM
              ? inverseFeeBtc(entry, qty, entryFeeRate)
              : qty * entry * entryFeeRate;
            cash -= entryFee;
            position = {
              side, entry, stop, qty, openTime: timestamp, capitalBefore: currentEquity,
              entryFee, entryFeeRate, exitFeeRate, funding: 0, fundingEvents: 0,
              riskBudget, atr: signal.atr, dailyRegime: signal.dailyRegime,
            };
            if (side === "LONG" ? instrument.low <= stop : instrument.high >= stop) {
              closePosition(stop, timestamp, "ATR/structure stop");
            }
          }
        }
      }
    }

    if (timestamp % DAY === 23 * HOUR) markEquity(cash, position, spot, perp, timestamp, equity, state, marginModel);
  }

  const lastSpot = spotHours.findLast(row => row.timestamp < until);
  const lastPerp = perpHours.findLast(row => row.timestamp < until);
  const lastMarket = position?.side === "LONG" ? lastSpot : lastPerp;
  if (position && !lastMarket) throw new Error("Candle penilaian posisi BTCUSDT tidak tersedia.");
  if (paper) {
    const unrealized = position
      ? (coinM
        ? inversePnlBtc(position.side, position.entry, lastMarket.close, position.qty)
        : (position.side === "LONG" ? lastMarket.close - position.entry : position.entry - lastMarket.close) * position.qty)
        + position.funding
        - (coinM
          ? inverseFeeBtc(lastMarket.close, position.qty, position.exitFeeRate)
          : Math.abs(lastMarket.close * position.qty) * position.exitFeeRate)
      : 0;
    // The risk high-water mark is based on daily closes in both modes.
    return { trades, balance: cash + unrealized, open: position, checkpoint: { cash, position, peak: state.peak } };
  }
  if (position) closePosition(lastMarket.close, lastMarket.timestamp + HOUR, "End of backtest");
  if (equity.at(-1)?.date === iso(until)) equity.pop();
  equity.push({ date: iso(until), value: cash, drawdown: state.peak > 0 ? Math.max(0, 1 - cash / state.peak) : 0 });
  return { trades, equity, stats: calculateStats(trades, equity, capital, coinM ? 8 : 2) };
}


module.exports = {
  KEY,
  LABEL,
  HOUR,
  FOUR_HOURS,
  DAY,
  PROFILE_ID,
  PROFILE,
  iso,
  assertNotCancelled,
  ema,
  wilderAtr,
  buildDailyExits,
  buildEntrySignals,
  simulate,
};
