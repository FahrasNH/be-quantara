"use strict";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PROFILE = Object.freeze({
  id: "MD-EMA20-4H-R3",
  name: "MEAN_REVERSION",
  label: "Mean Drift",
  risk: 0.02,
  notional: 0.5,
  dailyFast: 20,
  dailySlow: 100,
  mean: 20,
  atr: 14,
  stopAtr: 2,
  maxHours: 2160,
  spotFee: 0.001,
  perpFee: 0.0004,
  entrySlip: 0.0002,
  exitSlip: 0.0005,
  fundingReserve: 0.0009,
});

const iso = timestamp => new Date(timestamp).toISOString();

function smootherState() {
  return { value: null, weight: 1, count: 0 };
}

function updateSmoother(state, alpha, minimum, input) {
  if (Number.isFinite(state.value)) state.weight *= 1 - alpha;
  if (Number.isFinite(input)) {
    state.value = Number.isFinite(state.value)
      ? (state.weight * state.value + alpha * input) / (state.weight + alpha)
      : input;
    state.weight = 1;
    state.count += 1;
  }
  return state.count >= minimum ? state.value : NaN;
}

function indicatorState(period) {
  return {
    period,
    mean: smootherState(),
    slow: smootherState(),
    atr: smootherState(),
    lastClose: null,
  };
}

function updateIndicators(state, bar) {
  const lastClose = Number.isFinite(state.lastClose) ? state.lastClose : NaN;
  const priorMean = Number.isFinite(state.mean.value) && state.mean.count >= state.period ? state.mean.value : NaN;
  const priorAtr = Number.isFinite(state.atr.value) && state.atr.count >= PROFILE.atr ? state.atr.value : NaN;
  let trueRange = bar.high - bar.low;
  if (Number.isFinite(lastClose)) {
    trueRange = Math.max(trueRange, Math.abs(bar.high - lastClose), Math.abs(bar.low - lastClose));
  }
  state.lastClose = bar.close;
  const average = updateSmoother(state.mean, 2 / (state.period + 1), state.period, bar.close);
  const slow = updateSmoother(state.slow, 2 / (PROFILE.dailySlow + 1), PROFILE.dailySlow, bar.close);
  const atr = updateSmoother(state.atr, 1 / PROFILE.atr, PROFILE.atr, trueRange);
  return { ...bar, average, slow, atr, priorMean, priorAtr };
}

function aggregate(block) {
  const quotes = block.filter(bar => Number.isFinite(bar.open));
  const valid = block.every(bar => bar.complete === 1) && block.some(bar => bar.volume > 0);
  if (!quotes.length) return { valid: false, open: NaN, high: NaN, low: NaN, close: NaN };
  return {
    valid,
    open: quotes[0].open,
    close: quotes.at(-1).close,
    high: Math.max(...quotes.map(bar => bar.high)),
    low: Math.min(...quotes.map(bar => bar.low)),
  };
}

function decision(day, bar) {
  if (!day?.valid) return { side: 0, exitLong: "", exitShort: "" };
  const up = day.average > day.slow && day.close > day.slow;
  const down = day.average < day.slow && day.close < day.slow;
  const distance = (day.close - day.priorMean) / day.priorAtr;
  const z = (bar.close - bar.priorMean) / bar.priorAtr;
  const buy = up && distance > 0 && bar.low <= bar.priorMean && z > 0 && z < PROFILE.stopAtr;
  const sell = down && distance < 0 && bar.high >= bar.priorMean && z < 0 && z > -PROFILE.stopAtr;
  return {
    side: bar.valid ? (buy ? 1 : sell ? -1 : 0) : 0,
    exitLong: distance <= -1 ? "drift" : down ? "regime" : "",
    exitShort: distance >= 1 ? "drift" : up ? "regime" : "",
    width: Math.max(PROFILE.stopAtr * bar.priorAtr, day.atr),
    mean: bar.priorMean,
    atr: bar.priorAtr,
  };
}

function createSignalState(snapshot = null) {
  if (snapshot) return structuredClone(snapshot);
  return {
    lastTime: null,
    dailyGroup: [],
    fourHourGroup: [],
    dailyIndicators: indicatorState(PROFILE.dailyFast),
    fourHourIndicators: indicatorState(PROFILE.mean),
    daily: null,
  };
}

function feedSignal(state, bar) {
  if (bar.time % HOUR !== 0 || (state.lastTime == null
    ? bar.time % DAY !== 0
    : bar.time !== state.lastTime + HOUR)) {
    throw new Error("Mean Drift R3 requires a contiguous UTC hourly grid beginning at midnight.");
  }
  state.lastTime = bar.time;
  state.dailyGroup.push(bar);
  state.fourHourGroup.push(bar);
  if (state.dailyGroup.length === 24) {
    const dailyBar = aggregate(state.dailyGroup);
    const completeDailyGroup = state.dailyGroup.every(item => item.complete === 1);
    state.daily = completeDailyGroup
      ? updateIndicators(state.dailyIndicators, dailyBar)
      : { ...dailyBar, average: NaN, slow: NaN, atr: NaN, priorMean: NaN, priorAtr: NaN };
    state.dailyGroup = [];
  }
  if (state.fourHourGroup.length !== 4) return null;
  const fourHourBar = aggregate(state.fourHourGroup);
  const completeFourHourGroup = state.fourHourGroup.every(item => item.complete === 1);
  const fourHour = completeFourHourGroup
    ? updateIndicators(state.fourHourIndicators, fourHourBar)
    : { ...fourHourBar, average: NaN, atr: NaN, priorMean: NaN, priorAtr: NaN };
  state.fourHourGroup = [];
  return decision(state.daily, fourHour);
}

function size(side, cash, reference, width, costs) {
  const fee = costs.enableFees ? (side === 1 ? PROFILE.spotFee : PROFILE.perpFee) : 0;
  const entrySlip = costs.enableSlippage ? PROFILE.entrySlip : 0;
  const exitSlip = costs.enableSlippage ? PROFILE.exitSlip : 0;
  const entry = reference * (1 + entrySlip * side);
  const stop = reference - width * side;
  const out = stop * (1 - exitSlip * side);
  const risk = side * (entry - out) + fee * (entry + out)
    + (side === -1 && costs.enableFees ? PROFILE.fundingReserve * entry : 0);
  const step = side === 1 ? 1e5 : 1e3;
  const quantity = Math.floor(Math.min(cash * PROFILE.risk / risk, cash * PROFILE.notional / entry) * step) / step;
  return stop > 0 && quantity * entry >= (side === 1 ? 10 : 100)
    ? { side, qty: quantity, entry, stop, fee }
    : null;
}

function normalizeFunding(funding = []) {
  const map = new Map();
  for (const event of funding) {
    const timestamp = Number(event.timestamp);
    const rate = Number(event.fundingRate ?? event.rate);
    if (!Number.isSafeInteger(timestamp) || !Number.isFinite(rate)) continue;
    const hour = Math.floor(timestamp / HOUR) * HOUR;
    const current = map.get(hour) || { rate: 0, mark: NaN };
    current.rate += rate;
    const mark = Number(event.markPrice ?? event.mark);
    if (Number.isFinite(mark) && mark > 0) current.mark = mark;
    map.set(hour, current);
  }
  return map;
}

/**
 * Shared deterministic engine for backtest and paper mode. Strategy decisions
 * use completed 1d/4h bars. Orders use the next available hourly open.
 */
function simulateMeanDriftR3({ spotHours, perpHours = [], funding = [] }, options = {}) {
  const {
    from, until, capital = 1000, resume = null, paper = false,
    allowEntry = true, enableFees = true, enableSlippage = true,
  } = options;
  if (!Number.isFinite(capital) || capital <= 0 || !Number.isSafeInteger(from)
    || !Number.isSafeInteger(until) || from >= until || from % HOUR || until % HOUR) {
    throw new RangeError("Mean Drift memerlukan modal positif dan rentang UTC per jam yang valid.");
  }
  const signalState = createSignalState(resume?.signalState);
  let event = resume?.event || null;
  let cash = Number.isFinite(resume?.cash) ? resume.cash : capital;
  let position = resume?.position ? structuredClone(resume.position) : null;
  const perpByTime = new Map(perpHours.map(bar => [bar.timestamp, bar]));
  const fundingByTime = normalizeFunding(enableFees ? funding : []);
  const trades = [];
  const equity = paper ? [] : [{ timestamp: from, balance: capital }];
  let lastSpot = null;
  const costOptions = { enableFees: enableFees !== false, enableSlippage: enableSlippage !== false };

  for (const sourceBar of spotHours) {
    const now = sourceBar.timestamp;
    if (!Number.isSafeInteger(now) || now >= until || now <= (signalState.lastTime ?? -Infinity)) continue;
    const bar = {
      time: now,
      open: sourceBar.open,
      high: sourceBar.high,
      low: sourceBar.low,
      close: sourceBar.close,
      volume: sourceBar.volume,
      complete: sourceBar.complete == null ? (sourceBar.filled ? 0 : 1) : Number(sourceBar.complete),
      openOk: sourceBar.openOk == null ? (sourceBar.filled ? 0 : 1) : Number(sourceBar.openOk),
    };
    if (now < from) {
      event = feedSignal(signalState, bar);
      lastSpot = sourceBar;
      continue;
    }
    if (bar.time % HOUR !== 0) throw new Error("Candle Mean Drift tidak sejajar UTC.");
    const contract = perpByTime.get(now);
    if (now >= Date.parse("2020-01-01T00:00:00.000Z") && !contract && (position?.side === -1 || event?.side === -1)) {
      throw new Error(`Candle perpetual BTCUSDT hilang pada ${iso(now)}.`);
    }

    const settlement = fundingByTime.get(now);
    if (position?.side === -1 && settlement?.rate) {
      const mark = Number.isFinite(settlement.mark) ? settlement.mark : Number(contract?.open);
      if (Number.isFinite(mark)) {
        const fund = position.qty * mark * settlement.rate;
        position.funding += fund;
        cash += fund;
      }
    }

    if (!position && allowEntry && event?.side && bar.openOk === 1) {
      const quote = event.side === 1 ? sourceBar : contract;
      if (quote && Number.isFinite(quote.open)) {
        const width = event.width * quote.open / bar.open;
        const order = size(event.side, cash, quote.open, width, costOptions);
        if (order) {
          position = {
            ...order,
            entryTime: now,
            mean: event.mean,
            atr: event.atr,
            before: cash,
            funding: 0,
            pending: "",
            entryFee: order.qty * order.entry * order.fee,
          };
          cash -= position.entryFee;
        }
      }
    }

    let marked = cash;
    if (position) {
      const current = position.side === 1 ? sourceBar : contract;
      if (now > position.entryTime && !position.pending) {
        position.pending = (position.side === 1 ? event?.exitLong : event?.exitShort)
          || (now - position.entryTime >= PROFILE.maxHours * HOUR ? "time" : "");
      }
      if (Number.isFinite(current?.open)) {
        const side = position.side;
        const gap = side * (current.open - position.stop) <= 0;
        const touched = side === 1 ? current.low <= position.stop : current.high >= position.stop;
        // A synthetic bar keeps timestamps aligned but contains no executable
        // market observation. If a position crosses one, assume its stop was
        // hit so an unknown multi-hour price path cannot improve the result.
        const dataGap = current.filled === true;
        const reason = gap ? "gap" : dataGap ? "data-gap" : position.pending || (touched ? "stop" : (!paper && now + HOUR === until ? "end" : ""));
        if (reason) {
          const rawExit = reason === "gap" || (reason !== "data-gap" && position.pending)
            ? current.open
            : reason === "data-gap" || touched ? position.stop : current.close;
          const exitSlip = costOptions.enableSlippage ? PROFILE.exitSlip : 0;
          const exit = rawExit * (1 - side * exitSlip);
          const exitFee = position.qty * exit * position.fee;
          const gross = position.qty * side * (exit - position.entry);
          // Funding was posted to cash at its settlement hour. Avoid adding it
          // again on close while retaining the signed total in trade output.
          cash += gross - exitFee;
          const closedAt = reason === "gap" || reason === "data-gap" || position.pending ? now : now + HOUR;
          trades.push({
            ...position,
            closedAt,
            exit,
            reason,
            gross,
            fees: position.entryFee + exitFee,
            fund: position.funding,
            pnl: cash - position.before,
            after: cash,
            balance: cash,
          });
          position = null;
          marked = cash;
        } else {
          marked = cash + side * position.qty * (current.close - position.entry);
        }
      }
    }
    if (!position) marked = cash;
    if ((now + HOUR) % DAY === 0) equity.push({ timestamp: now + HOUR, balance: marked });
    event = feedSignal(signalState, bar);
    lastSpot = sourceBar;
  }

  if (signalState.lastTime == null || signalState.lastTime < until - HOUR) {
    throw new Error("Data hourly Mean Drift tidak mencakup seluruh rentang backtest.");
  }
  if (!paper && position) throw new Error("Posisi Mean Drift belum ditutup pada akhir backtest.");
  const balance = position
    ? cash + position.side * position.qty * ((position.side === 1 ? lastSpot : perpByTime.get(signalState.lastTime))?.close - position.entry)
    : cash;
  const checkpoint = { cash, position, signalState, event };
  return { trades, equity, balance, cash, open: position, checkpoint, lastPrice: lastSpot?.close };
}

function calculateStats(trades, equity, initialCapital, from, until) {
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
    initialCapital: initialCapital.toFixed(2),
    finalCapital: finalCapital.toFixed(2),
    realizedCapital: finalCapital.toFixed(2),
    totalReturn: ((finalCapital / initialCapital - 1) * 100).toFixed(2),
    cagr: years >= 1 && finalCapital > 0 ? ((Math.pow(finalCapital / initialCapital, 1 / years) - 1) * 100).toFixed(2) : null,
    maxDrawdown: (maxDrawdown * 100).toFixed(2),
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length * 100).toFixed(2) : "0.00",
    profitFactor: grossLoss ? (grossWin / grossLoss).toFixed(2) : (grossWin ? "Inf" : "0.00"),
    totalFees: trades.reduce((sum, trade) => sum + trade.fees, 0).toFixed(2),
    totalFunding: trades.reduce((sum, trade) => sum + trade.fund, 0).toFixed(2),
    sharpe: std ? (Math.sqrt(365.25) * mean / std).toFixed(2) : "0.00",
  };
}

module.exports = { PROFILE, HOUR, DAY, aggregate, decision, feedSignal, size, simulateMeanDriftR3, calculateStats };
