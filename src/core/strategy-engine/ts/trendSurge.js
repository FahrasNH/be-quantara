"use strict";

const { buildSignals, completeWeeks, DAY, H4 } = require("./btcP1Signals");
const { planP1, INTRADAY, M15 } = require("./btcP1");
const { inversePnlBtc, inverseFeeBtc, inverseUnitRiskBtc, portfolioQuantityUsd } = require("../../execution-engine/coinMargin");

const M5 = M15 / 3;
const PROFILE = require("../../../config/trendSurgeProfile");

function dailyContext(daily) {
  const days = new Map();
  let fast, slow, atr = 0, sum = 0;
  for (let i = 0; i < daily.length; i++) {
    const { close, high, low, timestamp } = daily[i];
    const prev = i ? daily[i - 1].close : close;
    fast = i ? fast + 2 / 21 * (close - fast) : close;
    slow = i ? slow + 2 / 101 * (close - slow) : close;
    const tr = Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev));
    atr = i < 14 ? (atr * i + tr) / (i + 1) : (atr * 13 + tr) / 14;
    sum += close - (i >= 200 ? daily[i - 200].close : 0);
    if (i < 199 || timestamp - daily[i - 199].timestamp !== 199 * DAY) continue;
    const lag = daily[i - 90].close;
    const phase = close > sum / 200 && close > lag ? "Bull"
      : close < sum / 200 && close < lag ? "Bear" : "Mixed";
    // Today's high must not be included in its own breakout threshold.
    const high55 = close > Math.max(...daily.slice(i - 55, i).map(b => b.high));
    days.set(timestamp + DAY, { phase, atr, high55, uptrend: fast > slow });
  }
  return days;
}

function quantity(cash, peak, entry, stop, core, spot, marginModel = "linear") {
  const distance = Math.abs(entry - stop) / entry;
  if (!(distance > 0) || cash <= 0) return 0;
  const base = core ? PROFILE.spotWeight : Math.min(PROFILE.maxNotional, PROFILE.risk / distance);
  const dd = 1 - cash / peak;
  const scale = dd <= 0.12 ? 1 : Math.max(0.15, (0.27 - dd) / 0.15);
  const budget = Math.max(0, (cash - 0.73 * peak) / cash) / (distance + 0.009);
  if (marginModel === "coin_m") {
    const unitRisk = inverseUnitRiskBtc(entry, stop);
    if (!(unitRisk > 0)) return 0;
    const riskQty = cash * PROFILE.risk * scale / unitRisk;
    const exposureQty = Math.min(base * scale, budget) * cash * entry;
    return portfolioQuantityUsd(Math.min(riskQty, exposureQty));
  }
  const step = spot ? 0.00001 : 0.001;
  const qty = Math.floor(Math.min(base * scale, budget) * cash / entry / step) * step;
  return qty * entry >= (spot ? 10 : 50) ? qty : 0;
}

// P1 contributes signal geometry only. The portfolio owns sizing and settlement.
function simulate({ days, bars, signals }, {
  from, until, capital = 1000, enableFees = true, enableSlippage = true,
  resume = null, allowEntry = true, marginModel = "linear",
}) {
  const coinM = marginModel === "coin_m";
  if (!Number.isFinite(capital) || capital <= 0 || !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(until) || until <= from || from % M5 || until % M5) {
    throw new RangeError("Trend Surge membutuhkan modal positif dan rentang UTC 5 menit yang valid.");
  }
  const seen = new Set(resume?.seen), trades = [], equity = [];
  const entrySlip = enableSlippage ? PROFILE.entrySlip : 0;
  const exitSlip = enableSlippage ? PROFILE.exitSlip : 0;
  let cash = capital, balance = capital, peak = capital, dd = 0, ddDate = null;
  let day, info, at, cursor = 0, pause = 0, losses = 0, traded = 0, lost = 0;
  let pos = null, pending = null, stopped = false, halt = false, exposed = 0;
  if (resume) {
    ({ cash, balance, peak, dd, ddDate, day, pause, losses, traded, lost, pos, pending, stopped, halt } = resume);
    info = days.get(day);
    if (day !== Math.floor(from / DAY) * DAY) day = null;
  }
  const blocked = () => !allowEntry || traded >= 4 || losses >= 3 || lost >= 0.06 || halt;

  function mark(high, low) {
    if (!(low > 0) || !Number.isFinite(high)) throw new RangeError("Invalid Trend Surge equity");
    peak = Math.max(peak, high);
    if (1 - low / peak > dd) {
      dd = 1 - low / peak;
      ddDate = at;
    }
  }

  function fill(order) {
    const spot = order.sign > 0;
    const q = quantity(cash, peak, order.entry, order.stop, order.core, spot, marginModel);
    if (!q) return;
    const fee = enableFees ? (spot && !coinM ? PROFILE.spotFee : PROFILE.perpFee) : 0;
    pos = { ...order, q, entryTime: at, peakOnEntry: peak, fee, phase: info.phase,
      instrument: coinM ? "coin_m_perpetual" : (spot ? "spot" : "linear_perpetual"),
      sizeUnit: coinM ? "USD" : "base", marginUnit: coinM ? "BTC" : "USDT", marginModel,
      pnlCurrency: coinM ? "BTC" : "USDT", notional: coinM ? q / order.entry / cash : q * order.entry / cash,
      // P4-55 uses a conservative fixed carry cost on every perpetual leg.
      rate: (spot && !coinM) || !enableFees ? 0 : PROFILE.funding8h };
    pending = null;
    traded++;
  }

  function close(quote, why, closedAt) {
    const { entry, sign, entryTime, q, fee, rate } = pos;
    const exit = quote * (1 - sign * exitSlip);
    const gross = coinM
      ? inversePnlBtc(sign > 0 ? "LONG" : "SHORT", entry, exit, q)
      : q * sign * (exit - entry);
    const fees = coinM
      ? inverseFeeBtc(entry, q, fee) + inverseFeeBtc(exit, q, fee)
      : q * fee * (entry + exit);
    const fund = coinM
      ? q * rate * (closedAt - entryTime) / 28_800_000 / entry
      : q * entry * rate * (closedAt - entryTime) / 28_800_000;
    const pnl = gross - fees - fund;
    if (pnl < 0) {
      losses++;
      lost -= pnl / cash;
      pause = at + 2 * M5;
    } else losses = 0;
    const startingCash = cash;
    cash += pnl;
    balance = cash;
    trades.push({ ...pos, closedAt, exit, why, gross, fees, fund, pnl, startingCash, balance });
    mark(cash, cash);
    pos = null;
  }

  while (cursor < signals.length && signals[cursor].decision < from) cursor++;
  for (const bar of bars) {
    const t = bar.timestamp;
    if (t < from) continue;
    if (t >= until) break;
    at = t;
    const today = Math.floor(t / DAY) * DAY;
    if (today !== day) {
      if (day != null) equity.push({ timestamp: day + DAY, balance, phase: info.phase });
      day = today;
      info = days.get(day);
      if (!info) throw new Error("Data harian Trend Surge tidak lengkap pada " + new Date(day).toISOString());
      losses = traded = lost = 0;
      if (!info.uptrend || info.high55) stopped = false;
    }
    if (pending && t >= pending.expires) pending = null;
    if (pos?.core && t === day && !info.uptrend) close(bar.open, "trend", t);
    while (cursor < signals.length && signals[cursor].decision <= t) {
      const s = signals[cursor++];
      if (s.breakoutKey) {
        if (seen.has(s.breakoutKey)) continue;
        if (!pos || pos.core) seen.add(s.breakoutKey);
      }
      if (s.unavailable || (pos && !pos.core) || blocked() || t < pause || s.decision !== t) continue;
      const actual = bar.open * (1 + (s.side === "LONG" ? 1 : -1) * entrySlip);
      const plan = planP1(s, undefined, actual);
      if (!plan) continue;
      const { leg, sign, entry, stop, target, limit } = plan;
      const order = { leg, decision: t, sign, entry, stop, target, limit };
      // The cash is reserved at submission, even if the limit later expires.
      if (pos?.core) close(bar.open, "P1", t);
      if (blocked()) continue;
      if (limit) pending = { ...order, expires: t + INTRADAY.ttl * M15 };
      else {
        pending = null;
        fill(order);
      }
    }
    if (pending && !pos && !blocked() &&
        (pending.sign > 0 ? bar.low <= pending.entry : bar.high >= pending.entry)) fill(pending);
    if (t === day && info.uptrend && !stopped && !pending && !pos && !blocked() && t >= pause) {
      const entry = bar.open * (1 + entrySlip);
      fill({ core: true, leg: "Spot", decision: t, sign: 1, entry,
        stop: entry - Math.min(entry * 0.20, 3 * info.atr), target: null, limit: false });
    }
    if (pos) {
      exposed++;
      const { entry, stop, target, sign, entryTime, q, fee, rate, limit } = pos;
      const hit = sign > 0 ? bar.low <= stop : bar.high >= stop;
      const canExit = target != null && (!limit || Math.floor(t / M15) > Math.floor(entryTime / M15));
      const win = canExit && (sign > 0 ? bar.high >= target : bar.low <= target);
      const quote = entryTime < t && sign * (bar.open - stop) < 0 ? bar.open : stop;
      const cost = coinM
        ? inverseFeeBtc(entry, q, fee) + q * rate * (t + M5 - entryTime) / 28_800_000 / entry
        : q * entry * (fee + rate * (t + M5 - entryTime) / 28_800_000);
      const value = p => cash + (coinM
        ? inversePnlBtc(sign > 0 ? "LONG" : "SHORT", entry, p, q)
        : q * sign * (p - entry)) - cost;
      // Conservative intrabar bound: best price before worst, SL before TP.
      const best = sign > 0 ? bar.high : bar.low;
      const high = value(canExit && sign * (best - target) > 0 ? target : best);
      const low = value(hit ? quote : (sign > 0 ? bar.low : bar.high));
      mark(Math.max(high, low), low);
      if (hit || win) {
        if (hit && pos.core) stopped = true;
        close(hit ? quote : target, hit ? "SL" : "TP", t + M5);
      } else balance = value(bar.close);
    }
    if (balance <= 0.72 * peak) {
      halt = true;
      pending = null;
      if (pos) close(bar.close, "halt", t + M5);
    }
  }
  if (!info) throw new Error("Data 5m Trend Surge kosong.");
  equity.push({ timestamp: until, balance, phase: info.phase });
  // Only recent Donchian buckets can recur on the next 5m decision.
  const checkpoint = { cash, balance, peak, dd, ddDate, day, pause, losses, traded, lost,
    pos, pending, stopped, halt, seen: [...seen].slice(-8) };
  return { cash, balance, peak, dd, ddDate, halt, trades, equity, open: pos, pending, checkpoint,
    exposure: exposed * M5 / (until - from) };
}

function runTrendSurge({ daily, h4, m15, bars }, options) {
  const { from, until } = options;
  const closed = (rows, step) => rows.filter(b => b.timestamp + step <= until);
  const inputs = { daily: closed(daily, DAY), h4: closed(h4, H4), m15: closed(m15, M15) };
  if (completeWeeks(inputs.daily.filter(b => b.timestamp + DAY <= from)).length < 50 ||
      inputs.h4.filter(b => b.timestamp + H4 <= from).length < 50 ||
      inputs.m15.filter(b => b.timestamp + M15 <= from).length < 100) {
    throw new Error("Data pemanasan Trend Surge tidak cukup. Dibutuhkan minimal 50 minggu lengkap sebelum mulai.");
  }
  return simulate({ days: dailyContext(inputs.daily), bars, signals: buildSignals({ ...inputs, since: from }) }, options);
}

module.exports = { PROFILE, M5, dailyContext, quantity, simulate, runTrendSurge };
