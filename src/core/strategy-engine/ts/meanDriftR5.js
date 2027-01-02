"use strict";

const {
  inversePnlBtc,
  inverseFeeBtc,
  inverseUnitRiskBtc,
  portfolioQuantityUsd,
} = require("../../execution-engine/coinMargin");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const PROFILE = Object.freeze({
  id: "MD-EMA30-1D-R5",
  name: "MEAN_REVERSION",
  label: "Mean Drift",
  risk: 0.03,
  notional: 0.5,
  fast: 30,
  slow: 100,
  atr: 14,
  entryAtr: 1,
  exitAtr: 0,
  stopAtr: 2,
  spotFee: 0.001,
  perpFee: 0.0004,
  entrySlip: 0.0002,
  exitSlip: 0.0005,
  fundingReserve: 0.0009,
});

function indicatorState() {
  return { ema: null, atr: null, previousClose: null, closes: [], sum: 0 };
}

function createSignalState(snapshot = null) {
  if (snapshot) return structuredClone(snapshot);
  return { lastTime: null, dailyGroup: [], indicators: indicatorState(), event: null };
}

function validDailyGroup(bars) {
  return bars.length === 24 && bars.every(bar => bar.complete === 1 && !bar.filled)
    && bars.some(bar => bar.volume > 0);
}

function updateDailySignal(state, timestamp) {
  const bars = state.dailyGroup;
  state.dailyGroup = [];
  if (!validDailyGroup(bars)) {
    state.event = null;
    return;
  }

  const close = bars[23].close;
  const high = Math.max(...bars.map(bar => bar.high));
  const low = Math.min(...bars.map(bar => bar.low));
  const { indicators } = state;
  let trueRange = high - low;
  if (Number.isFinite(indicators.previousClose)) {
    trueRange = Math.max(trueRange, Math.abs(high - indicators.previousClose), Math.abs(low - indicators.previousClose));
  }

  const priorEma = indicators.ema;
  const priorAtr = indicators.atr;
  const lag = indicators.closes.length >= PROFILE.slow
    ? indicators.closes.at(-PROFILE.slow)
    : null;
  indicators.sum += close - (lag ?? 0);
  const slowMean = lag == null ? NaN : indicators.sum / PROFILE.slow;
  indicators.ema = indicators.ema == null
    ? close
    : indicators.ema + (close - indicators.ema) * 2 / (PROFILE.fast + 1);
  indicators.atr = indicators.atr == null
    ? trueRange
    : indicators.atr + (trueRange - indicators.atr) / PROFILE.atr;
  indicators.previousClose = close;
  indicators.closes.push(close);
  if (indicators.closes.length > PROFILE.slow) indicators.closes.shift();

  const z = Number.isFinite(priorEma) && priorAtr > 0 ? (close - priorEma) / priorAtr : NaN;
  state.event = Number.isFinite(z) && Number.isFinite(slowMean) && indicators.atr > 0
    ? {
      time: timestamp + DAY,
      close,
      priorEma,
      priorAtr,
      ema: indicators.ema,
      atr: indicators.atr,
      slowMean,
      lag,
      z,
    }
    : null;
}

function feedSignal(state, bar) {
  if (bar.time % HOUR !== 0 || (state.lastTime == null
    ? bar.time % DAY !== 0
    : bar.time !== state.lastTime + HOUR)) {
    throw new Error("Mean Drift R5 membutuhkan grid UTC per jam yang berurutan dan dimulai pukul 00.00.");
  }
  state.lastTime = bar.time;
  state.dailyGroup.push(bar);
  if (state.dailyGroup.length === 24) updateDailySignal(state, bar.time - 23 * HOUR);
  return state.event;
}

function direction(event) {
  if (!event || !Number.isFinite(event.slowMean)) return 0;
  return Math.sign(event.close - event.slowMean);
}

function size(side, cash, reference, stop, costs) {
  const coinM = costs.marginModel === "coin_m";
  const fee = costs.enableFees ? (side === 1 && !coinM ? PROFILE.spotFee : PROFILE.perpFee) : 0;
  const fill = reference * (1 + side * (costs.enableSlippage ? PROFILE.entrySlip : 0));
  const exitAtStop = stop * (1 - side * (costs.enableSlippage ? PROFILE.exitSlip : 0));
  const reserve = (coinM || side === -1) && costs.enableFees ? PROFILE.fundingReserve : 0;
  const unitRisk = coinM
    ? inverseUnitRiskBtc(fill, exitAtStop) + fee / fill + fee / exitAtStop + reserve / fill
    : side * (fill - exitAtStop) + fee * (fill + exitAtStop) + reserve * fill;
  if (!(unitRisk > 0) || !(fill > 0)) return null;
  const lotStep = side === 1 ? 100_000 : 1_000;
  const maxQty = coinM ? cash * fill * PROFILE.notional : cash * PROFILE.notional / fill;
  const requested = Math.min(cash * PROFILE.risk / unitRisk, maxQty);
  const qty = coinM ? portfolioQuantityUsd(requested) : Math.floor(requested * lotStep) / lotStep;
  if (stop <= 0 || !qty || (!coinM && qty * fill < (side === 1 ? 10 : 100))) return null;
  return { side, qty, fill, entry: fill, stop, fee, unitRisk };
}

function normalizeFunding(funding = []) {
  const map = new Map();
  for (const item of funding) {
    const timestamp = Number(item.timestamp);
    const rate = Number(item.fundingRate ?? item.rate);
    if (!Number.isSafeInteger(timestamp) || !Number.isFinite(rate)) continue;
    const hour = Math.floor(timestamp / HOUR) * HOUR;
    const current = map.get(hour) || { rate: 0, mark: NaN };
    current.rate += rate;
    const mark = Number(item.markPrice ?? item.mark);
    if (Number.isFinite(mark) && mark > 0) current.mark = mark;
    map.set(hour, current);
  }
  return map;
}

function completeBar(sourceBar) {
  const complete = sourceBar.complete == null ? !sourceBar.filled : Number(sourceBar.complete) === 1;
  const openOk = sourceBar.openOk == null ? !sourceBar.filled : Number(sourceBar.openOk) === 1;
  return {
    time: sourceBar.timestamp,
    open: sourceBar.open,
    high: sourceBar.high,
    low: sourceBar.low,
    close: sourceBar.close,
    volume: sourceBar.volume,
    complete: complete ? 1 : 0,
    openOk: openOk ? 1 : 0,
    filled: sourceBar.filled === true,
  };
}

/**
 * Shared R5 portfolio simulator for Backtest and Vault dry-run.
 * Signals use completed daily candles. Entries and exits execute at the next
 * UTC daily open. Stop checks use hourly candles. No exchange order is sent.
 */
function simulateMeanDriftR5({ spotHours, perpHours = [], funding = [] }, options = {}) {
  const { from, until, capital = 1000, resume = null, paper = false,
    allowEntry = true, enableFees = true, enableSlippage = true,
    marginModel = "linear" } = options;
  const coinM = marginModel === "coin_m";
  if (!Number.isFinite(capital) || capital <= 0 || !Number.isSafeInteger(from)
    || !Number.isSafeInteger(until) || from >= until || from % HOUR || until % HOUR) {
    throw new RangeError("Mean Drift R5 memerlukan modal positif dan rentang UTC per jam yang valid.");
  }

  const signalState = createSignalState(resume?.signalState);
  let event = resume?.event ?? signalState.event ?? null;
  let cash = Number.isFinite(resume?.cash) ? resume.cash : capital;
  let position = resume?.position ? structuredClone(resume.position) : null;
  const perpByTime = new Map(perpHours.map(bar => [bar.timestamp, bar]));
  const fundingByTime = normalizeFunding(enableFees ? funding : []);
  const trades = [];
  const equity = paper ? [] : [{ timestamp: from, balance: capital }];
  const costOptions = {
    enableFees: enableFees !== false,
    enableSlippage: enableSlippage !== false,
    marginModel,
  };
  let lastSpot = null;
  let lastPerp = null;
  let lastBalance;

  for (const sourceBar of spotHours) {
    const now = sourceBar.timestamp;
    if (!Number.isSafeInteger(now) || now >= until || now <= (signalState.lastTime ?? -Infinity)) continue;
    const bar = completeBar(sourceBar);
    const dayOpen = now % DAY === 0;
    if (now < from) {
      event = feedSignal(signalState, bar);
      lastSpot = sourceBar;
      continue;
    }

    const contract = perpByTime.get(now) || null;
    const settlement = fundingByTime.get(now);
    if (position && (coinM || position.side === -1) && settlement?.rate) {
      const mark = Number.isFinite(settlement.mark) ? settlement.mark : Number(contract?.open);
      if (Number.isFinite(mark) && mark > 0) {
        const amount = coinM
          ? -position.side * position.qty * settlement.rate / mark
          : position.qty * mark * settlement.rate;
        position.funding += amount;
        cash += amount;
      }
    }

    if (dayOpen) {
      const side = direction(event);
      if (position) {
        position.pending = Boolean(event && (position.side * event.z <= PROFILE.exitAtr
          || side * position.side < 0));
      } else if (allowEntry && event && bar.openOk === 1 && Number.isFinite(bar.open)) {
        const entrySide = side && side * event.z >= PROFILE.entryAtr ? side : 0;
        const quote = entrySide === 1 ? sourceBar : contract;
        if (entrySide && quote && !quote.filled && Number.isFinite(quote.open)) {
          const stop = quote.open - entrySide * PROFILE.stopAtr * event.atr * quote.open / bar.open;
          const order = size(entrySide, cash, quote.open, stop, costOptions);
          if (order) {
            const entryFee = coinM
              ? inverseFeeBtc(order.fill, order.qty, order.fee)
              : order.qty * order.fill * order.fee;
            position = {
              ...order,
              entryTime: now,
              before: cash,
              entryFee,
              funding: 0,
              pending: false,
              signalTime: event.time,
              signalClose: event.close,
              priorEma: event.priorEma,
              priorAtr: event.priorAtr,
              atr: event.atr,
              lag: event.lag,
              sma: event.slowMean,
              z: event.z,
              ema: event.ema,
            };
            cash -= entryFee;
          }
        }
      }
    }

    if (!position) {
      lastBalance = cash;
    } else {
      const observed = position.side === 1 ? sourceBar : contract;
      const hole = !observed || observed.filled === true || !Number.isFinite(observed.open);
      if (hole) {
        const last = (position.side === 1 ? lastSpot : lastPerp)?.close;
        lastBalance = cash + (coinM
          ? inversePnlBtc(position.side, position.fill, last, position.qty)
          : position.qty * position.side * (last - position.fill));
      } else {
        const gap = position.side * (observed.open - position.stop) <= 0;
        const touched = position.side === 1 ? observed.low <= position.stop : observed.high >= position.stop;
        const exitAtOpen = gap || position.pending;
        const ending = !paper && now + HOUR === until;
        const reason = gap ? "gap" : position.pending ? "signal" : touched ? "stop" : ending ? "end" : "";
        if (reason) {
          const rawExit = exitAtOpen ? observed.open : touched ? position.stop : observed.close;
          const exit = rawExit * (1 - position.side * (costOptions.enableSlippage ? PROFILE.exitSlip : 0));
          const exitFee = coinM
            ? inverseFeeBtc(exit, position.qty, position.fee)
            : position.qty * exit * position.fee;
          const gross = coinM
            ? inversePnlBtc(position.side, position.fill, exit, position.qty)
            : position.qty * position.side * (exit - position.fill);
          const fees = position.entryFee + exitFee;
          cash += gross - exitFee;
          const pnl = cash - position.before;
          const closedAt = exitAtOpen ? now : now + HOUR;
          const slippage = position.qty * (Math.abs(position.fill - (position.fill / (1 + position.side * (costOptions.enableSlippage ? PROFILE.entrySlip : 0))))
            + Math.abs(exit - rawExit));
          trades.push({
            ...position,
            exit,
            rawExit,
            closedAt,
            hours: (closedAt - position.entryTime) / HOUR,
            reason,
            why: reason,
            gross,
            fees,
            fee: fees,
            fund: position.funding,
            funding: position.funding,
            slippage,
            pnl,
            after: cash,
            balance: cash,
            ret: position.before > 0 ? pnl / position.before : 0,
            R: position.unitRisk > 0 ? pnl / (position.qty * position.unitRisk) : 0,
            instrument: coinM ? "coin_m_perpetual" : (position.side === 1 ? "spot" : "linear_perpetual"),
            sizeUnit: coinM ? "USD" : "base",
            marginUnit: coinM ? "BTC" : "USDT",
            marginModel,
          });
          position = null;
          lastBalance = cash;
        } else {
          lastBalance = cash + (coinM
            ? inversePnlBtc(position.side, position.fill, observed.close, position.qty)
            : position.qty * position.side * (observed.close - position.fill));
        }
      }
    }

    if ((now + HOUR) % DAY === 0 && !paper) equity.push({ timestamp: now + HOUR, balance: lastBalance });
    event = feedSignal(signalState, bar);
    lastSpot = sourceBar;
    if (contract) lastPerp = contract;
  }

  if (signalState.lastTime == null || signalState.lastTime < until - HOUR) {
    throw new Error("Data hourly Mean Drift R5 tidak mencakup seluruh rentang backtest.");
  }
  if (!paper && position) throw new Error("Posisi Mean Drift R5 belum ditutup pada akhir backtest.");
  const lastObserved = position?.side === -1 ? lastPerp : lastSpot;
  const balance = position && Number.isFinite(lastObserved?.close)
    ? cash + (coinM
      ? inversePnlBtc(position.side, position.fill, lastObserved.close, position.qty)
      : position.qty * position.side * (lastObserved.close - position.fill))
    : cash;
  const checkpoint = { cash, position, signalState, event };
  return { trades, equity, balance, cash, open: position, checkpoint, lastPrice: lastSpot?.close };
}

function calculateStats(trades, equity, initialCapital, from, until, precision = 2) {
  const wins = trades.filter(trade => trade.pnl > 0);
  const losses = trades.filter(trade => trade.pnl < 0);
  const grossWin = wins.reduce((sum, trade) => sum + trade.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
  const values = equity.map(row => row.balance);
  if (!values.length || equity[0]?.timestamp !== from) values.unshift(initialCapital);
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
  const years = (until - from) / (365.25 * DAY);
  return {
    initialCapital: initialCapital.toFixed(precision),
    finalCapital: finalCapital.toFixed(precision),
    realizedCapital: finalCapital.toFixed(precision),
    totalReturn: ((finalCapital / initialCapital - 1) * 100).toFixed(2),
    cagr: years >= 1 && finalCapital > 0 ? ((Math.pow(finalCapital / initialCapital, 1 / years) - 1) * 100).toFixed(2) : null,
    maxDrawdown: (maxDrawdown * 100).toFixed(2),
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length * 100).toFixed(2) : "0.00",
    profitFactor: grossLoss ? (grossWin / grossLoss).toFixed(2) : (grossWin ? "Inf" : "0.00"),
    totalFees: trades.reduce((sum, trade) => sum + trade.fees, 0).toFixed(precision),
    totalFunding: trades.reduce((sum, trade) => sum + trade.fund, 0).toFixed(precision),
    sharpe: std ? (Math.sqrt(365.25) * mean / std).toFixed(2) : "0.00",
  };
}

module.exports = {
  PROFILE,
  PROFILE_ID: PROFILE.id,
  KEY: PROFILE.name,
  LABEL: PROFILE.label,
  HOUR,
  DAY,
  createSignalState,
  direction,
  size,
  feedSignal,
  simulateMeanDriftR5,
  calculateStats,
};
