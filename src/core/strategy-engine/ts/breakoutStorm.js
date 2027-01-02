"use strict";

const PROFILE = require("../../../config/breakoutStormProfile");
const {
  inversePnlBtc,
  inverseFeeBtc,
  inverseUnitRiskBtc,
  inverseAverageEntry,
  portfolioQuantityUsd,
} = require("../../execution-engine/coinMargin");

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_SYNTHETIC_BAR_RATE = 0.005;
const MAX_CONSECUTIVE_SYNTHETIC_BARS = 6;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

function median(values) {
  if (!values.length) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function rollingMedianBefore(values, index, length) {
  if (index < length) return NaN;
  return median(values.slice(index - length, index));
}

function rollingExtremeBefore(values, index, length, max = false) {
  if (index < length) return NaN;
  const window = values.slice(index - length, index);
  return max ? Math.max(...window) : Math.min(...window);
}

function mean(values, start, end) {
  if (start < 0 || end >= values.length) return NaN;
  let sum = 0;
  for (let i = start; i <= end; i++) sum += values[i];
  return sum / (end - start + 1);
}

/** Daily indicators use only information available at that candle's close. */
function buildDailySignals(daily) {
  const closes = daily.map(item => item.close);
  const highs = daily.map(item => item.high);
  const lows = daily.map(item => item.low);
  const volumes = daily.map(item => item.volume);
  const tr = [];
  const atr = [];
  const normalizedAtr = [];
  const sma = [];
  const signal = [];
  const closePrefix = [0];
  for (const close of closes) closePrefix.push(closePrefix.at(-1) + close);

  for (let i = 0; i < daily.length; i++) {
    const bar = daily[i];
    const previousClose = i ? daily[i - 1].close : bar.close;
    tr[i] = Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
    if (i === PROFILE.atrPeriod - 1) atr[i] = mean(tr, 0, i);
    else if (i >= PROFILE.atrPeriod) atr[i] = ((atr[i - 1] * (PROFILE.atrPeriod - 1)) + tr[i]) / PROFILE.atrPeriod;
    else atr[i] = NaN;

    normalizedAtr[i] = Number.isFinite(atr[i]) && bar.close > 0 ? atr[i] / bar.close : NaN;
    sma[i] = i >= PROFILE.regimeLookback - 1
      ? (closePrefix[i + 1] - closePrefix[i + 1 - PROFILE.regimeLookback]) / PROFILE.regimeLookback
      : NaN;

    const resistance = rollingExtremeBefore(highs, i, PROFILE.breakoutLookback, true);
    const support = rollingExtremeBefore(lows, i, PROFILE.breakoutLookback, false);
    const exitFloor = rollingExtremeBefore(lows, i, PROFILE.exitLookback, false);
    const exitCeiling = rollingExtremeBefore(highs, i, PROFILE.exitLookback, true);
    const volumeMedian = rollingMedianBefore(volumes, i, 20);
    const volumeRatio = volumeMedian > 0 ? bar.volume / volumeMedian : NaN;
    const clv = bar.high > bar.low ? (bar.close - bar.low) / (bar.high - bar.low) : 0.5;
    const trueRangeRatio = i >= 19 ? mean(tr, i - 4, i) / mean(tr, i - 19, i) : NaN;
    const atrBaseline = rollingMedianBefore(normalizedAtr, i, PROFILE.ratioLookback);
    const relativeAtr = atrBaseline > 0 ? normalizedAtr[i] / atrBaseline : NaN;
    const atrMultiple = Number.isFinite(relativeAtr)
      ? clamp(PROFILE.atrBaseMultiple * Math.sqrt(relativeAtr), PROFILE.atrMinMultiple, PROFILE.atrMaxMultiple)
      : NaN;
    const hasRegimeInputs = Number.isFinite(sma[i]) && i >= Math.max(90, PROFILE.regimeLookback - 1 + 20);
    const bull = hasRegimeInputs && bar.close > sma[i] && bar.close > daily[i - 90].close && sma[i] > sma[i - 20];
    const bear = hasRegimeInputs && bar.close < sma[i] && bar.close < daily[i - 90].close && sma[i] < sma[i - 20];

    signal[i] = {
      timestamp: bar.timestamp,
      close: bar.close,
      atr: atr[i],
      atrMultiple,
      relativeAtr,
      resistance,
      support,
      volumeRatio,
      clv,
      regime: bull ? "Bull" : bear ? "Bear" : "Transition",
      bull,
      bear,
      early: Number.isFinite(resistance) && Number.isFinite(atr[i]) && Number.isFinite(trueRangeRatio)
        && bar.close > sma[i] && bar.high < resistance && bar.close >= resistance - atr[i]
        && clv >= 0.60 && trueRangeRatio <= 1,
      breakout: Number.isFinite(resistance) && bar.close > sma[i] && bar.close > resistance
        && volumeRatio >= PROFILE.volumeRatioMin,
      sell: Number.isFinite(exitFloor) && bar.close < exitFloor,
      cover: Number.isFinite(exitCeiling) && bar.close > exitCeiling,
      breakdown: bear && Number.isFinite(support) && bar.close < support,
    };
  }
  return signal;
}

function validateBars(rows, step, start, until, name, options = {}) {
  if (!Array.isArray(rows) || !rows.length) throw new Error(`Data ${name} kosong.`);
  const byTimestamp = new Map();
  const fillSparseGaps = options.fillSparseGaps === true;
  const maxSyntheticBarRate = options.maxSyntheticBarRate ?? MAX_SYNTHETIC_BAR_RATE;
  const maxConsecutiveSyntheticBars = options.maxConsecutiveSyntheticBars ?? MAX_CONSECUTIVE_SYNTHETIC_BARS;
  for (const bar of rows) {
    if (!bar || !Number.isSafeInteger(bar.timestamp) || bar.timestamp % step ||
        ![bar.open, bar.high, bar.low, bar.close, bar.volume].every(Number.isFinite) ||
        bar.low <= 0 || bar.low > Math.min(bar.open, bar.close) ||
        bar.high < Math.max(bar.open, bar.close) || bar.volume < 0) {
      throw new Error(`Data ${name} mengandung candle tidak valid.`);
    }
    if (!bar.filled) byTimestamp.set(bar.timestamp, bar);
  }
  const first = Math.ceil(start / step) * step;
  const last = Math.floor((until - 1) / step) * step;
  const expected = Math.floor((last - first) / step) + 1;
  if (expected <= 0) throw new Error(`Rentang data ${name} tidak valid.`);
  const complete = [];
  let previous = null;
  let missing = 0;
  let firstMissing = null;
  let consecutiveMissing = 0;
  let maxConsecutiveMissing = 0;
  for (let timestamp = first; timestamp <= last; timestamp += step) {
    let bar = byTimestamp.get(timestamp);
    if (!bar) {
      missing++;
      consecutiveMissing++;
      maxConsecutiveMissing = Math.max(maxConsecutiveMissing, consecutiveMissing);
      if (firstMissing == null) firstMissing = timestamp;
      if (fillSparseGaps && previous) {
        const price = previous.close;
        bar = {
          timestamp,
          date: new Date(timestamp).toISOString(),
          open: price,
          high: price,
          low: price,
          close: price,
          volume: 0,
          filled: true,
        };
      }
    } else {
      consecutiveMissing = 0;
    }
    if (bar) {
      complete.push(bar);
      previous = bar;
    }
  }
  const maxSyntheticBars = Math.max(1, Math.floor(expected * maxSyntheticBarRate));
  const sparseRepairAllowed = fillSparseGaps && complete.length === expected &&
    missing <= maxSyntheticBars && maxConsecutiveMissing <= maxConsecutiveSyntheticBars;
  if (missing && !sparseRepairAllowed) {
    const limit = fillSparseGaps
      ? `; pengisian dibatasi maksimal ${maxSyntheticBars} candle total dan ${maxConsecutiveSyntheticBars} candle berurutan`
      : "";
    throw new Error(`Data ${name} belum lengkap: ${missing}/${expected} candle hilang; gap pertama ${new Date(firstMissing).toISOString()}${limit}.`);
  }
  return complete;
}

function markEquity(high, low, timestamp, state) {
  if (!(low > 0) || !Number.isFinite(high)) throw new RangeError("Ekuitas Breakout Storm tidak valid.");
  // Research assumes the favorable intrabar extreme occurs first (high then
  // low for long, low then high for short). Update the peak before measuring
  // this bar's adverse extreme so intraday drawdown includes that path.
  const peak = Math.max(state.peak, high);
  const drawdown = Math.max(0, 1 - low / peak);
  if (drawdown > state.maxDrawdown) {
    state.maxDrawdown = drawdown;
    state.drawdownAt = timestamp;
  }
  state.peak = peak;
}

function simulateBreakoutStorm({ daily, spotHours, perpHours, funding }, options = {}) {
  const { from, until, capital = 1000, enableFees = true, enableSlippage = true,
    paper = false, resume = null, allowEntry = true, marginModel = "linear" } = options;
  const coinM = marginModel === "coin_m";
  const step = paper ? HOUR : DAY;
  const firstDay = Math.floor(from / DAY) * DAY;
  const lastDay = Math.floor((until - 1) / DAY) * DAY;
  if (!Number.isFinite(capital) || capital <= 0 || !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(until) || from >= until || from % step || until % step) {
    throw new RangeError("Breakout Storm membutuhkan modal positif dan rentang UTC harian yang valid.");
  }

  // Exchanges can omit intervals without OHLCV. Rebuild only small sparse gaps
  // as flat, zero-volume bars so time indexing stays aligned; larger gaps fail.
  const dailyBars = validateBars(daily, DAY, firstDay - 400 * DAY, paper ? lastDay : until, "spot 1d", {
    fillSparseGaps: !paper,
    maxConsecutiveSyntheticBars: 1,
  });
  const executableSpot = validateBars(spotHours, HOUR, from, until, "spot 1h", { fillSparseGaps: !paper });
  const executablePerp = validateBars(perpHours, HOUR, from, until, "perpetual 1h", { fillSparseGaps: !paper });
  const fundingEvents = (funding || [])
    .filter(item => Number.isSafeInteger(item.timestamp) && Number.isFinite(item.fundingRate))
    .filter(item => item.timestamp >= from && item.timestamp < until)
    .sort((a, b) => a.timestamp - b.timestamp);
  if (!paper && enableFees && !fundingEvents.length) throw new Error("Riwayat funding BTCUSDT tidak tersedia untuk rentang backtest ini.");

  const signals = buildDailySignals(dailyBars);
  const dailyIndex = new Map(dailyBars.map((bar, i) => [bar.timestamp, i]));
  const spotByTime = new Map(executableSpot.map(bar => [bar.timestamp, bar]));
  const perpByTime = new Map(executablePerp.map(bar => [bar.timestamp, bar]));
  const fundingByTime = new Map();
  const fundingAppliedAt = new Set();
  for (const item of fundingEvents) {
    const hour = Math.floor(item.timestamp / HOUR) * HOUR;
    const rows = fundingByTime.get(hour) || [];
    rows.push(item);
    fundingByTime.set(hour, rows);
  }

  const spotFee = enableFees ? (coinM ? PROFILE.perpFee : PROFILE.spotFee) : 0;
  const perpFee = enableFees ? PROFILE.perpFee : 0;
  const entrySlip = enableSlippage ? PROFILE.entrySlippage : 0;
  const exitSlip = enableSlippage ? PROFILE.exitSlippage : 0;
  const state = resume ? structuredClone(resume) : { cash: capital, peak: capital, maxDrawdown: 0, drawdownAt: null, position: null };
  const trades = [];
  const equity = [{ timestamp: from, balance: capital, regime: "Transition" }];
  let fundingEventsApplied = 0;
  let exposureHours = 0;

  const positionEquity = price => {
    const position = state.position;
    if (!position) return state.cash;
    return state.cash + (coinM
      ? inversePnlBtc(position.side, inverseAverageEntry(position.legs), price, position.qty)
      : (position.side === 1 ? position.qty * price : position.qty * (position.entry - price)));
  };

  function closePosition(quote, timestamp, reason) {
    const position = state.position;
    if (!position) return;
    const exit = quote * (1 - position.side * exitSlip);
    const feeRate = position.side === 1 ? spotFee : perpFee;
    const fee = coinM
      ? inverseFeeBtc(exit, position.qty, feeRate)
      : position.qty * exit * feeRate;
    const gross = position.legs.reduce((sum, leg) => sum + (coinM
      ? inversePnlBtc(position.side, leg.price, exit, leg.qty)
      : leg.qty * position.side * (exit - leg.price)), 0);
    const averageEntry = coinM ? inverseAverageEntry(position.legs)
      : position.legs.reduce((sum, leg) => sum + leg.qty * leg.price, 0) / position.qty;
    if (coinM) state.cash += gross - fee;
    else if (position.side === 1) state.cash += position.qty * exit - fee;
    else state.cash += position.qty * (position.entry - exit) - fee;
    const pnl = state.cash - position.before;
    trades.push({
      entryTime: position.entryTime,
      decisionTime: position.decisionTime,
      closedAt: timestamp,
      entry: averageEntry,
      initialEntry: position.entry,
      exit,
      stop: position.stop,
      side: position.side,
      qty: position.qty,
      initialQty: position.initialQty,
      addedQty: position.addedQty,
      before: position.before,
      gross,
      fee: position.fees + fee,
      funding: position.funding,
      pnl,
      balance: state.cash,
      reason,
      regime: position.regime,
      volumeRatio: position.volumeRatio,
      atr: position.atr,
      atrRatio: position.atrRatio,
      atrMultiple: position.atrMultiple,
      riskBudget: position.riskBudget,
      confirmed: position.confirmed,
      instrument: coinM ? "coin_m_perpetual" : (position.side === 1 ? "spot" : "linear_perpetual"),
      sizeUnit: coinM ? "USD" : "base",
      marginUnit: coinM ? "BTC" : "USDT",
      marginModel,
      pnlCurrency: coinM ? "BTC" : "USDT",
      fundingEvents: position.fundingEvents,
    });
    state.position = null;
    markEquity(state.cash, state.cash, timestamp, state);
  }

  function applyFunding(hourTimestamp) {
    for (const event of fundingByTime.get(hourTimestamp) || []) {
      if (fundingAppliedAt.has(event.timestamp)) continue;
      fundingAppliedAt.add(event.timestamp);
      const position = state.position;
      if (!enableFees || !position || (!coinM && position.side !== -1)) continue;
      // Positive funding is paid to a short; negative funding is a cost.
      const mark = Number(event.markPrice);
      const flow = coinM
        ? -position.side * position.qty * event.fundingRate / mark
        : -position.side * position.qty * mark * event.fundingRate;
      state.cash += flow;
      position.funding += flow;
      position.fundingEvents++;
      fundingEventsApplied++;
    }
  }

  function openLong(open, timestamp, signal, tag) {
    const position = state.position;
    const part = tag === "break" ? 1 : 0.5;
    const entry = open * (1 + entrySlip);
    if (tag === "probe" && entry >= signal.resistance) return;
    const equityBefore = position ? positionEquity(open) : state.cash;
    const stopFloor = position?.stop ?? 0.01;
    const stop = Math.max(entry - signal.atrMultiple * signal.atr, stopFloor);
    if (!(stop < entry)) return;
    const unitRisk = coinM
      ? inverseUnitRiskBtc(entry, stop) + spotFee / entry + spotFee / stop
      : entry * (1 + spotFee) - stop * (1 - exitSlip) * (1 - spotFee);
    const allowedRisk = position
      ? Math.min(part * signal.riskBudget * position.before,
        Math.max(0, signal.riskBudget * position.before - position.riskNet))
      : part * signal.riskBudget * equityBefore;
    const currentNotional = position ? position.qty : 0;
    const notionalRoom = position
      ? (coinM
        ? Math.max(0, Math.min(PROFILE.maxNotional * equityBefore * entry - currentNotional,
          part * PROFILE.maxNotional * equityBefore * entry))
        : Math.max(0, Math.min(PROFILE.maxNotional * equityBefore - currentNotional * open,
          part * PROFILE.maxNotional * equityBefore)))
      : (coinM ? part * PROFILE.maxNotional * equityBefore * entry : part * PROFILE.maxNotional * equityBefore);
    const affordable = coinM ? Infinity : Math.max(0, state.cash / (entry * (1 + spotFee)));
    const requested = Math.min(
      allowedRisk / unitRisk,
      coinM ? notionalRoom : notionalRoom / entry,
      affordable,
    );
    const quantity = coinM ? portfolioQuantityUsd(requested) : Math.floor(requested * 100_000) / 100_000;
    if (!quantity || (!coinM && quantity * entry < 10)) return;

    const entryFee = coinM ? inverseFeeBtc(entry, quantity, spotFee) : quantity * entry * spotFee;
    state.cash -= coinM ? entryFee : quantity * entry * (1 + spotFee);
    if (!position) {
      state.position = {
        side: 1,
        tag,
        entry,
        stop,
        qty: quantity,
        initialQty: quantity,
        addedQty: 0,
        before: equityBefore,
        entryTime: timestamp,
        decisionTime: signal.timestamp,
        level: signal.resistance,
        atr: signal.atr,
        atrRatio: signal.relativeAtr,
        atrMultiple: signal.atrMultiple,
        riskBudget: signal.riskBudget,
        riskNet: quantity * unitRisk,
        fees: entryFee,
        funding: 0,
        fundingEvents: 0,
        bars: 0,
        confirmed: tag !== "probe",
        regime: signal.regime,
        volumeRatio: signal.volumeRatio,
        legs: [{ qty: quantity, price: entry }],
      };
    } else {
      position.qty += quantity;
      position.addedQty += quantity;
      position.riskNet += quantity * unitRisk;
      position.fees += entryFee;
      position.stop = stop;
      position.legs.push({ qty: quantity, price: entry });
      position.addedAt = timestamp;
      position.addedAtrMultiple = signal.atrMultiple;
      position.confirmed = true;
    }
    markEquity(positionEquity(open), positionEquity(open), timestamp, state);
  }

  function openShort(open, timestamp, signal) {
    const entry = open * (1 - entrySlip);
    const stop = entry * (1 + signal.atrMultiple * signal.atr / signal.close);
    const sizeStop = entry * (1 + signal.atrMultiple * signal.atr / signal.close);
    const unitRisk = coinM
      ? inverseUnitRiskBtc(entry, stop) + perpFee / entry + perpFee / stop + PROFILE.fundingRiskBuffer / entry
      : stop * (1 + exitSlip) * (1 + perpFee)
        - entry * (1 - perpFee) + entry * PROFILE.fundingRiskBuffer;
    const sizeUnitRisk = coinM
      ? inverseUnitRiskBtc(entry, sizeStop) + perpFee / entry + perpFee / sizeStop + PROFILE.fundingRiskBuffer / entry
      : sizeStop * (1 + exitSlip) * (1 + perpFee)
        - entry * (1 - perpFee) + entry * PROFILE.fundingRiskBuffer;
    if (!(unitRisk > 0)) return;
    const requested = Math.min(
      signal.riskBudget * state.cash / sizeUnitRisk,
      coinM ? PROFILE.maxNotional * state.cash * entry : PROFILE.maxNotional * state.cash / entry,
    );
    const quantity = coinM ? portfolioQuantityUsd(requested) : Math.floor(requested / 0.001) * 0.001;
    if (!quantity || (!coinM && quantity * entry < 100)) return;
    const entryFee = coinM ? inverseFeeBtc(entry, quantity, perpFee) : quantity * entry * perpFee;
    state.cash -= entryFee;
    state.position = {
      side: -1,
      tag: "short",
      entry,
      stop,
      qty: quantity,
      initialQty: quantity,
      addedQty: 0,
      before: state.cash + entryFee,
      entryTime: timestamp,
      decisionTime: signal.timestamp,
      level: signal.support,
      atr: signal.atr,
      atrRatio: signal.relativeAtr,
      atrMultiple: signal.atrMultiple,
      riskBudget: signal.riskBudget,
      riskNet: quantity * unitRisk,
      fees: entryFee,
      funding: 0,
      fundingEvents: 0,
      bars: 0,
      confirmed: true,
      regime: signal.regime,
      volumeRatio: signal.volumeRatio,
      legs: [{ qty: quantity, price: entry }],
    };
    markEquity(positionEquity(open), positionEquity(open), timestamp, state);
  }

  const lastHourly = executableSpot.at(-1)?.timestamp;
  for (let day = firstDay; day < until; day += DAY) {
    const fromHour = Math.max(day, from);
    const endHour = Math.min(day + DAY, until);
    // Only yesterday's completed daily candle is needed. On paper, the
    // midnight spot hour supplies the open without peeking at today's close.
    const index = dailyIndex.get(day - DAY);
    if (index == null) throw new Error("Data harian Breakout Storm tidak lengkap.");
    const signal = signals[index];
    if (day === fromHour) {
      const firstPerpHour = perpByTime.get(day);
      const dayBar = paper ? spotByTime.get(day) : dailyBars[index + 1];
      // Funding settles at the timestamp of the first hourly candle before the
      // open-of-day stop/channel decision, matching the research event order.
      applyFunding(day);
      const wasOpenAtDayStart = !!state.position;
      if (state.position?.side === 1) {
        if (dayBar.open <= state.position.stop) closePosition(dayBar.open, day, "gap_stop");
        else if (signal.sell) {
          markEquity(positionEquity(dayBar.open), positionEquity(dayBar.open), day, state);
          closePosition(dayBar.open, day, "10d_channel");
        }
        else if (!state.position.confirmed) {
          if (signal.close > state.position.level && signal.volumeRatio >= PROFILE.volumeRatioMin) {
            state.position.confirmed = true;
            if (allowEntry) openLong(dayBar.open, day, { ...signal, riskBudget: PROFILE.riskPerPosition }, "add");
          } else if (state.position.bars >= PROFILE.probeTimeoutDays) {
            markEquity(positionEquity(dayBar.open), positionEquity(dayBar.open), day, state);
            closePosition(dayBar.open, day, "probe_timeout");
          }
        }
      } else if (state.position?.side === -1) {
        const perpOpen = firstPerpHour.open;
        if (perpOpen >= state.position.stop) closePosition(perpOpen, day, "gap_stop");
        else if (signal.cover) {
          markEquity(positionEquity(perpOpen), positionEquity(perpOpen), day, state);
          closePosition(perpOpen, day, "10d_channel");
        }
      }
      const closedAtOpen = wasOpenAtDayStart && !state.position;

      if (allowEntry && !state.position && !closedAtOpen) {
        const basicRisk = PROFILE.riskPerPosition;
        if (signal.early || signal.breakout) {
          openLong(dayBar.open, day, { ...signal, riskBudget: basicRisk }, signal.early ? "probe" : "break");
        } else if (signal.breakdown && day >= Date.parse("2020-01-01T00:00:00.000Z")) {
          openShort(firstPerpHour.open, day, { ...signal, riskBudget: basicRisk });
        }
      }
    }

    for (let hour = fromHour; hour < endHour; hour += HOUR) {
      const spotBar = spotByTime.get(hour);
      const perpBar = perpByTime.get(hour);
      if (!spotBar || !perpBar) throw new Error(`Data eksekusi BTCUSDT 1h hilang pada ${new Date(hour).toISOString()}.`);
      if (hour !== day) applyFunding(hour);
      const position = state.position;
      if (!position) continue;
      exposureHours++;
      const bar = position.side === 1 ? spotBar : perpBar;
      if (position.side === 1) {
        if (bar.open <= position.stop) {
          closePosition(bar.open, hour, "gap_stop");
        } else if (bar.low <= position.stop) {
          const exit = position.stop;
          markEquity(positionEquity(bar.high), positionEquity(exit), hour, state);
          closePosition(exit, hour + HOUR, "atr_stop");
        } else {
          markEquity(positionEquity(bar.high), positionEquity(bar.low), hour, state);
        }
      } else if (bar.open >= position.stop) {
        closePosition(bar.open, hour, "gap_stop");
      } else if (bar.high >= position.stop) {
        const exit = position.stop;
        markEquity(positionEquity(bar.low), positionEquity(exit), hour, state);
        closePosition(exit, hour + HOUR, "atr_stop");
      } else {
        markEquity(positionEquity(bar.low), positionEquity(bar.high), hour, state);
      }
    }

    if (state.position) {
      const lastSpot = spotByTime.get(endHour - HOUR);
      const lastPerp = perpByTime.get(endHour - HOUR);
      const lastBar = state.position.side === 1 ? lastSpot : lastPerp;
      if (endHour === day + DAY) state.position.bars++;
      equity.push({
        timestamp: endHour,
        balance: positionEquity(lastBar.close),
        regime: signal.regime,
      });
    } else {
      equity.push({ timestamp: endHour, balance: state.cash, regime: signal.regime });
    }
    if (!paper && day + DAY >= until && state.position) {
      const lastBar = state.position.side === 1 ? spotByTime.get(lastHourly) : perpByTime.get(lastHourly);
      closePosition(lastBar.close, until, "period_end");
      equity[equity.length - 1].balance = state.cash;
    }
  }

  if (paper) {
    return { trades, balance: equity.at(-1).balance, open: state.position, checkpoint: state };
  }

  const finalCapital = state.cash;
  const years = (until - from) / (365.25 * DAY);
  const dailyReturns = equity.slice(1).map((row, i) => row.balance / equity[i].balance - 1);
  const meanReturn = dailyReturns.reduce((sum, value) => sum + value, 0) / Math.max(1, dailyReturns.length);
  const variance = dailyReturns.reduce((sum, value) => sum + (value - meanReturn) ** 2, 0)
    / Math.max(1, dailyReturns.length - 1);
  const standardDeviation = Math.sqrt(variance);
  const precision = coinM ? 8 : 2;
  const stats = {
    initialCapital: capital.toFixed(precision),
    finalCapital: finalCapital.toFixed(precision),
    realizedCapital: finalCapital.toFixed(precision),
    unrealizedPnl: (0).toFixed(precision),
    totalReturn: ((finalCapital / capital - 1) * 100).toFixed(2),
    cagr: years >= 1 ? ((Math.pow(finalCapital / capital, 1 / years) - 1) * 100).toFixed(2) : null,
    maxDrawdown: (state.maxDrawdown * 100).toFixed(2),
    drawdownAt: state.drawdownAt ? new Date(state.drawdownAt).toISOString() : null,
    totalTrades: trades.length,
    wins: trades.filter(trade => trade.pnl > 0).length,
    losses: trades.filter(trade => trade.pnl <= 0).length,
    winningTrades: trades.filter(trade => trade.pnl > 0).length,
    losingTrades: trades.filter(trade => trade.pnl <= 0).length,
    winRate: trades.length ? (100 * trades.filter(trade => trade.pnl > 0).length / trades.length).toFixed(2) : "0.00",
    totalFees: trades.reduce((sum, trade) => sum + trade.fee, 0).toFixed(precision),
    totalFunding: trades.reduce((sum, trade) => sum + trade.funding, 0).toFixed(precision),
    sharpe: standardDeviation ? (Math.sqrt(365.25) * meanReturn / standardDeviation).toFixed(2) : "0.00",
    exposurePct: (100 * exposureHours / ((until - from) / HOUR)).toFixed(2),
  };
  const grossProfit = trades.reduce((sum, trade) => sum + Math.max(0, trade.pnl), 0);
  const grossLoss = Math.abs(trades.reduce((sum, trade) => sum + Math.min(0, trade.pnl), 0));
  stats.profitFactor = grossLoss ? (grossProfit / grossLoss).toFixed(2) : null;
  return { trades, equity, stats, finalCapital, maxDrawdown: state.maxDrawdown,
    drawdownAt: state.drawdownAt, fundingEventsApplied, openPosition: state.position, exposureHours,
    dataQuality: {
      dailySyntheticBars: dailyBars.filter(bar => bar.filled).length,
      spotHourlySyntheticBars: executableSpot.filter(bar => bar.filled).length,
      perpetualHourlySyntheticBars: executablePerp.filter(bar => bar.filled).length,
    } };
}

module.exports = { PROFILE, HOUR, DAY, buildDailySignals, validateBars, simulateBreakoutStorm };
