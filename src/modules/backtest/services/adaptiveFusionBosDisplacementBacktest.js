"use strict";

const history = require("./HistoricalKlinesService");
const { readFundingHistory } = require("./breakoutStormBacktest");
const { validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");

const KEY = "AF_BOS_DISPLACEMENT";
const LABEL = "Adaptive Fusion · BOS + Displacement (research)";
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
const ALLOWED_PARAMETERS = new Set(["capital", "profileId", "strategyDisplayName"]);

function iso(timestamp) {
  return new Date(timestamp).toISOString();
}

function dateRange(opts = {}) {
  const range = history.periodToRange(opts.periodId, opts.customStart, opts.customEnd);
  const from = Math.ceil(Number(range?.startMs) / HOUR) * HOUR;
  const until = Math.floor(Math.min(Number(range?.endMs) + 1, Date.now()) / HOUR) * HOUR;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) ||
      from < history.MIN_HISTORICAL_MS || from >= until) {
    throw new Error("Rentang Adaptive Fusion Research harus memiliki candle BTCUSDT mulai 1 Januari 2020.");
  }
  return { from, until };
}

function validateResearchRequest(opts = {}) {
  if (String(opts.strategyKey || "").toUpperCase() !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  if (String(opts.sym || "").toUpperCase() !== "BTCUSDT") {
    return "Adaptive Fusion Research hanya mendukung BTCUSDT.";
  }
  if (!Number.isFinite(Number(opts.capital ?? parameters.capital ?? 1000)) ||
      Number(opts.capital ?? parameters.capital ?? 1000) <= 0) {
    return "Modal backtest Adaptive Fusion Research harus lebih besar dari nol.";
  }
  if (parameters.profileId != null && parameters.profileId !== PROFILE_ID) {
    return `Profil Adaptive Fusion Research tidak dikenal. Gunakan ${PROFILE_ID}.`;
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate ||
      Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Adaptive Fusion Research memakai aturan tetap; parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
  }
  return null;
}

function assertNotCancelled(job) {
  if (job?.aborted || job?.abortController?.signal.aborted) {
    throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
  }
}

async function readRange(source, timeframe, start, end, job, label) {
  const isPerpetual = source.market === "perpetual";
  const symbol = isPerpetual ? "BTC/USDT:USDT" : "BTC/USDT";
  const step = history.CANDLE_INTERVAL_MS[timeframe];
  if (!step) throw new Error(`Timeframe ${timeframe} tidak didukung untuk riset Adaptive Fusion.`);
  const chunkBars = Math.min(timeframe === "1d" ? 4_000 : 20_000, history.MAX_BARS);
  const chunkMs = chunkBars * step;
  const rows = [];
  for (let cursor = start; cursor < end; cursor += chunkMs) {
    const next = Math.min(cursor + chunkMs, end);
    const candles = await source.read(symbol, timeframe, cursor, next - 1, {
      abortSignal: job?.abortController?.signal,
      retryPartial: true,
      onProgress: (loaded, total) => {
        if (!total) return;
        const pct = Math.min(88, Math.round(8 + 80 * (cursor - start + loaded * step) / (end - start)));
        job?.progress?.({ phase: "fetch", pct, message: `Adaptive Fusion Research · ${source.exchange} ${source.market || "spot"} ${timeframe} · ${label}` });
      },
    });
    rows.push(...candles.filter(item => item.timestamp >= cursor && item.timestamp < next));
  }
  return rows.sort((a, b) => a.timestamp - b.timestamp);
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

function calculateStats(trades, equity, initialCapital) {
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
    finalCapital: finalCapital.toFixed(2),
    profitFactor: grossLoss ? (grossWin / grossLoss).toFixed(2) : (grossWin ? "Inf" : "0.00"),
    avgWin: avgWin.toFixed(2),
    avgLoss: avgLoss.toFixed(2),
    riskReward: avgLoss ? (avgWin / avgLoss).toFixed(2) : "0.00",
    maxDrawdown: (maxDrawdown * 100).toFixed(2),
    sharpe: std ? (Math.sqrt(365.25) * mean / std).toFixed(2) : "0.00",
    totalFees: trades.reduce((sum, row) => sum + (row.fee || 0), 0).toFixed(2),
  };
}

function markEquity(cash, position, spot, perp, timestamp, equity, state) {
  if (timestamp % DAY !== 23 * HOUR) return;
  let value = cash;
  if (position) {
    const candle = position.side === "LONG" ? spot : perp;
    if (candle) {
      const price = candle.close;
      const gross = position.side === "LONG"
        ? (price - position.entry) * position.qty
        : (position.entry - price) * position.qty;
      value += gross + position.funding - Math.abs(price * position.qty) * position.exitFeeRate;
    }
  }
  state.peak = Math.max(state.peak, value);
  equity.push({ date: iso(timestamp + HOUR - 1), value, drawdown: state.peak > 0 ? (state.peak - value) / state.peak : 0 });
}

function simulate({ daily, fourHours, spotHours, perpHours, funding, from, until, capital, enableFees, enableSlippage, job }) {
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
  let cash = capital;
  let position = null;
  const trades = [];
  const equity = [{ date: iso(from), value: capital }];
  const state = { peak: capital };
  const startedAt = spotHours.find(row => row.timestamp >= from)?.timestamp;
  if (!Number.isSafeInteger(startedAt)) throw new Error("Candle spot BTCUSDT tidak tersedia pada rentang yang dipilih.");

  function closePosition(rawExit, timestamp, reason, marketOpen = false) {
    if (!position) return;
    const pos = position;
    const slipPrice = pos.side === "LONG" ? rawExit * (1 - exitSlip) : rawExit * (1 + exitSlip);
    const gross = pos.side === "LONG" ? (slipPrice - pos.entry) * pos.qty : (pos.entry - slipPrice) * pos.qty;
    const exitFee = Math.abs(slipPrice * pos.qty) * pos.exitFeeRate;
    const pnl = gross + pos.funding - exitFee - pos.entryFee;
    cash += gross + pos.funding - exitFee;
    trades.push({
      date: iso(timestamp), openTime: iso(pos.openTime), closeTime: iso(timestamp),
      strategy: LABEL, strategyKey: KEY, strategyLabel: LABEL, winningComponent: KEY,
      component: "BOS + displacement", instrument: pos.side === "LONG" ? "spot" : "linear_perpetual",
      side: pos.side === "LONG" ? "LONG" : "SHORT", entry: pos.entry, exit: slipPrice,
      sl: pos.stop, size: pos.qty, grossPnl: gross, fee: pos.entryFee + exitFee,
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
      if (!position || position.side !== "SHORT") continue;
      const notional = position.qty * (Number(event.markPrice) || Number(perp?.open) || position.entry);
      position.funding += notional * Number(event.fundingRate || 0);
      position.fundingEvents++;
    }

    let closedThisHour = false;
    if (position) {
      const market = position.side === "LONG" ? spot : perp;
      if (market) {
        const gap = position.side === "LONG" ? market.open <= position.stop : market.open >= position.stop;
        const hit = position.side === "LONG" ? market.low <= position.stop : market.high >= position.stop;
        if (gap || hit) {
          closePosition(gap ? market.open : position.stop, timestamp, "ATR/structure stop", gap);
          closedThisHour = true;
        } else if (dailyExits.get(timestamp)?.[position.side === "LONG" ? "long" : "short"]) {
          closePosition(market.open, timestamp, "Daily structure / EMA exit", true);
          closedThisHour = true;
        }
      }
    }

    if (!position && !closedThisHour) {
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
          const entryFeeRate = side === "LONG" ? fees.spotFee : fees.perpFee;
          const exitFeeRate = entryFeeRate;
          const unitRisk = distance + entry * entryFeeRate + stop * exitFeeRate + entry * entrySlip + stop * exitSlip +
            (side === "SHORT" ? entry * fees.shortFundingRiskBuffer : 0);
          const currentEquity = cash;
          const drawdown = state.peak > 0 ? Math.max(0, 1 - currentEquity / state.peak) : 0;
          const riskBudget = PROFILE.risk * Math.max(0.5, Math.min(1, 1 - (drawdown - 0.12) / 0.30));
          const requestedQty = Math.min(currentEquity * riskBudget / unitRisk, PROFILE.maxNotional * currentEquity / entry);
          const qtyStep = side === "LONG" ? 100_000 : 1_000;
          const qty = Math.floor(requestedQty * qtyStep) / qtyStep;
          const minNotional = side === "LONG" ? 10 : 100;
          if (Number.isFinite(qty) && qty > 0 && qty * entry >= minNotional) {
            const entryFee = qty * entry * entryFeeRate;
            cash -= entryFee;
            position = {
              side, entry, stop, qty, openTime: timestamp, capitalBefore: currentEquity,
              entryFee, entryFeeRate, exitFeeRate, funding: 0, fundingEvents: 0,
              riskBudget, atr: signal.atr, dailyRegime: signal.dailyRegime,
            };
          }
        }
      }
    }

    if (timestamp % DAY === 23 * HOUR) markEquity(cash, position, spot, perp, timestamp, equity, state);
  }

  if (position) {
    const lastSpot = spotHours.at(-1);
    const lastPerp = perpHours.at(-1);
    const last = position.side === "LONG" ? lastSpot : lastPerp;
    if (last) closePosition(last.close, last.timestamp + HOUR, "End of backtest");
  }
  const finalTimestamp = until - 1;
  if (equity.at(-1)?.date !== iso(finalTimestamp)) equity.push({ date: iso(finalTimestamp), value: cash, drawdown: state.peak > 0 ? (state.peak - cash) / state.peak : 0 });
  return { trades, equity, stats: calculateStats(trades, equity, capital) };
}

async function runAdaptiveFusionBosDisplacementJob(job, userId, opts = {}, injectedSource) {
  const problem = validateResearchRequest(opts);
  if (problem) throw new Error(problem);
  const { from, until } = dateRange(opts);
  const capital = Number(opts.capital ?? opts.parameters?.capital ?? 1000);
  const enableFees = opts.enableFees !== false;
  const enableSlippage = !!opts.enableSlippage;
  const warmStart = Math.max(history.MIN_HISTORICAL_MS, Math.floor((from - 120 * DAY) / FOUR_HOURS) * FOUR_HOURS);
  const dailyStart = Math.max(history.MIN_HISTORICAL_MS, Math.floor(warmStart / DAY) * DAY);
  const source = injectedSource || await history.createSpotSource(userId, opts.exchangeType);
  const exchange = String(source.exchange || opts.exchangeType || "").toLowerCase();
  if (!history.SUPPORTED.has(exchange)) throw new Error("Pilih exchange Binance, Bitget, atau OKX untuk Adaptive Fusion Research.");
  const contract = history.createBinancePerpetualSource();

  const [dailyRaw, fourHoursRaw, spotHoursRaw, perpHoursRaw] = await Promise.all([
    readRange(source, "1d", dailyStart, until, job, "daily trend"),
    readRange(source, "4h", warmStart, until, job, "structure + displacement"),
    readRange(source, "1h", from, until, job, "spot execution"),
    readRange(contract, "1h", from, until, job, "perpetual short execution"),
  ]);
  assertNotCancelled(job);
  const daily = validateBars(dailyRaw, DAY, dailyStart, until, "spot daily", {
    fillSparseGaps: true, maxConsecutiveSyntheticBars: 1,
  });
  const fourHours = validateBars(fourHoursRaw, FOUR_HOURS, warmStart, until, "spot 4h", {
    fillSparseGaps: true, maxConsecutiveSyntheticBars: 1,
  });
  const spotHours = validateBars(spotHoursRaw, HOUR, from, until, "spot 1h", { fillSparseGaps: true });
  const perpHours = validateBars(perpHoursRaw, HOUR, from, until, "perpetual 1h", { fillSparseGaps: true });
  if (daily.filter(row => !row.filled).length < 110 || fourHours.filter(row => !row.filled).length < 20 || spotHours.length < 2) {
    throw new Error("Data BTCUSDT belum cukup untuk pemanasan EMA100, ATR14, dan struktur 4 jam.");
  }

  const funding = enableFees
    ? await readFundingHistory(contract.exchange, from, until, perpHours, job)
    : [];
  assertNotCancelled(job);
  job?.progress?.({ phase: "compute", pct: 92, message: "Adaptive Fusion Research · daily bias + 4h BOS/displacement" });
  const result = simulate({ daily, fourHours, spotHours, perpHours, funding, from, until, capital, enableFees, enableSlippage, job });
  const report = {
    ok: true,
    engine: "adaptive-fusion-bos-displacement-research",
    mode: "Adaptive Fusion Research · Daily EMA bias + 4h BOS/displacement",
    profileId: PROFILE_ID,
    strategyKey: KEY,
    symbol: "BTCUSDT",
    dataStart: iso(from), dataEnd: iso(until),
    entryTimeframe: "4h", executionTimeframe: "1h", htfTimeframe: "1d",
    entryBars: fourHours.filter(row => row.timestamp >= from && row.timestamp < until).length,
    executionBars: spotHours.length, htfBars: daily.filter(row => row.timestamp < from).length,
    exchange,
    exchangeLabel: `${exchange} spot + Binance perpetual BTCUSDT`,
    dataInfo: {
      "1d": { bars: daily.filter(row => row.timestamp >= from && row.timestamp < until && !row.filled).length, warmup: daily.filter(row => row.timestamp < from && !row.filled).length, syntheticBars: daily.filter(row => row.filled).length },
      "4h": { bars: fourHours.filter(row => row.timestamp >= from && row.timestamp < until && !row.filled).length, warmup: fourHours.filter(row => row.timestamp < from && !row.filled).length, syntheticBars: fourHours.filter(row => row.filled).length },
      "1h": { bars: spotHours.filter(row => !row.filled).length, syntheticBars: spotHours.filter(row => row.filled).length, perpetualBars: perpHours.filter(row => !row.filled).length, perpetualSyntheticBars: perpHours.filter(row => row.filled).length, fundingEvents: funding.length, perpetualExchange: contract.exchange },
    },
    trades: result.trades,
    equity: result.equity,
    stats: result.stats,
    researchOnly: true,
    feeSchedule: {
      spotFeeRate: enableFees ? PROFILE.spotFee : 0,
      perpFeeRate: enableFees ? PROFILE.perpFee : 0,
      funding: enableFees ? "Historical Binance funding" : "Disabled",
      entrySlippage: enableSlippage ? PROFILE.entrySlippage : 0,
      exitSlippage: enableSlippage ? PROFILE.exitSlippage : 0,
      chargesApplied: enableFees || enableSlippage,
    },
  };
  job.done(report);
  return report;
}

module.exports = {
  KEY,
  LABEL,
  PROFILE_ID,
  PROFILE,
  dateRange,
  validateResearchRequest,
  ema,
  wilderAtr,
  buildDailyExits,
  buildEntrySignals,
  simulate,
  runAdaptiveFusionBosDisplacementJob,
};
