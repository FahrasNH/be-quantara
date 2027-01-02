"use strict";

const { PROFILE, M5, runTrendSurge } = require("../../../core/strategy-engine/ts/trendSurge");
const { completeWeeks } = require("../../../core/strategy-engine/ts/btcP1Signals");
const { _computeTripleStats } = require("./RealStrategyBacktestService");
const history = require("./HistoricalKlinesService");

const DAY = 86_400_000;
const DAILY_WARMUP_DAYS = 400;
const REGIME_DAYS = 200;
const iso = ms => new Date(ms).toISOString();
const KEY = PROFILE.name;

function validateTrendRequest(opts = {}) {
  const { strategyKey, sym, entryTfOverride, htfTfOverride, grokGate, ragGate } = opts;
  const key = String(strategyKey || "").trim().toUpperCase();
  if (key !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  const components = parameters?.selectedComponents;
  if (sym !== "BTCUSDT") return "Trend Surge (P4-55) hanya mendukung BTCUSDT.";
  if (!Number.isFinite(opts.capital ?? 1000) || (opts.capital ?? 1000) <= 0) return "Modal tidak valid.";
  if (entryTfOverride || htfTfOverride || grokGate || ragGate || !parameters ||
      (components != null && (!Array.isArray(components) || components.some(k => k !== KEY))) ||
      (parameters.profileId != null && parameters.profileId !== PROFILE.profileId) ||
      Object.keys(parameters).some(k => !["capital", "selectedComponents", "strategyDisplayName", "profileId"].includes(k))) {
    return "Trend Surge menjalankan profil P4-55 utuh tanpa perubahan leg, timeframe, risiko, TP/SL atau gate.";
  }
  return null;
}

function dateRange(opts) {
  const range = history.portfolioExecutionRange(opts);
  const from = Math.ceil(range?.startMs / M5) * M5;
  const until = Math.floor(Math.min((range?.endMs ?? NaN) + 1, Date.now()) / M5) * M5;
  if (!Number.isFinite(from) || !Number.isFinite(until) || from < history.MIN_HISTORICAL_MS || from >= until) {
    throw new Error("Rentang backtest Trend Surge tidak valid atau belum memiliki candle tertutup.");
  }
  return { from, until };
}

// The regime for day D uses the 200 closed UTC candles ending on D-1.
// Retry only missing runs on the same spot venue, including the warm-up.
async function recoverDailyGaps(rows, source, start, end, requiredFrom, signal) {
  const present = new Set(rows.filter(c => !c.filled).map(c => c.timestamp));
  const recovered = [];
  for (let t = start; t < end; t += DAY) {
    if (present.has(t)) continue;
    const gapStart = t;
    while (t + DAY < end && !present.has(t + DAY)) t += DAY;
    if (signal?.aborted) throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
    const fresh = await source.read("BTC/USDT", "1d", gapStart, t + DAY - 1, { abortSignal: signal });
    for (const bar of fresh) {
      if (bar.filled || bar.timestamp < gapStart || bar.timestamp > t || present.has(bar.timestamp)) continue;
      present.add(bar.timestamp);
      recovered.push(bar);
    }
    // Older warm-up days are optional if 50 complete weeks remain.
    for (let day = Math.max(gapStart, requiredFrom); day <= t; day += DAY) {
      if (!present.has(day)) {
        throw new Error("Candle spot BTC/USDT 1d " + (source.exchange || "exchange terpilih") +
          " tanggal " + iso(day).slice(0, 10) + " UTC tetap tidak tersedia setelah pengambilan ulang. " +
          "Trend Surge membutuhkan " + REGIME_DAYS + " hari berurutan sebelum setiap hari simulasi.");
      }
    }
  }
  return recovered.length ? rows.concat(recovered).sort((a, b) => a.timestamp - b.timestamp) : rows;
}

async function loadTrendSurgeInputs(source, from, until, job, { paper = false } = {}) {
  const dataInfo = {}, inputs = {};
  const signal = job.abortController?.signal;
  const exchange = source.exchange || "exchange terpilih";
  const ranges = [
    // P4 needs 200 daily bars for its regime features and 50 closed weeks for
    // Swing signals. Avoid asking spot APIs for unrelated history back to 2017.
    ["daily", "1d", from - DAILY_WARMUP_DAYS * DAY],
    ["h4", "4h", from - 365 * DAY],
    ["m15", "15m", from - 90 * DAY],
    ["bars", "5m", from],
  ].map(([key, tf, start]) => {
    const step = history.CANDLE_INTERVAL_MS[tf];
    const begin = Math.floor(start / step) * step;
    const end = Math.floor(until / step) * step;
    return { key, tf, step, begin, end };
  });
  const total = ranges.reduce((n, r) => n + (r.end - r.begin) / r.step, 0);
  let processed = 0;
  let lastPct = -1;
  for (const { key, tf, step, begin, end } of ranges) {
    const candles = [];
    // Cap each temporary pagination map. Never silently shorten a requested window.
    const chunkSize = Math.min(history.MAX_BARS, 40_000) * step;
    for (let cursor = begin; cursor < end; cursor += chunkSize) {
      if (job.aborted || signal?.aborted) throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
      const next = Math.min(cursor + chunkSize, end);
      // Report progress across chunks without logging every API page.
      const onProgress = loaded => {
        const pct = Math.floor(95 * (processed + loaded) / total);
        if (loaded && pct === lastPct) return;
        lastPct = pct;
        job.progress({ phase: "fetch", pct, message: "Trend Surge · " + exchange +
          " · BTC/USDT spot " + tf + " · " + (candles.length + loaded) + "/" + (end - begin) / step });
      };
      onProgress(0);
      let rows = await source.read("BTC/USDT", tf, cursor, next - 1, { abortSignal: signal, onProgress });
      if (tf === "1d") {
        const required = Math.floor(from / DAY) * DAY - REGIME_DAYS * DAY;
        rows = await recoverDailyGaps(rows, source, cursor, next, required, signal);
      }
      for (const { timestamp, open, high, low, close, volume, filled } of rows) {
        if (timestamp < cursor || timestamp >= next || timestamp % step || filled) continue;
        if (![timestamp, open, high, low, close, volume].every(Number.isFinite) ||
            low <= 0 || low > Math.min(open, close) || high < Math.max(open, close) ||
            volume < 0 || timestamp <= candles.at(-1)?.timestamp) {
          throw new Error("Data spot " + tf + " tidak valid atau tidak berurutan.");
        }
        candles.push({ timestamp, open, high, low, close, volume });
      }
      processed += (next - cursor) / step;
    }
    const expected = (end - Math.floor(from / step) * step) / step;
    const actual = candles.filter(c => c.timestamp >= Math.floor(from / step) * step).length;
    const missing = expected - actual;
    const firstTs = candles[0]?.timestamp;
    const lastTs = candles.at(-1)?.timestamp;
    // Do not fill gaps in historical signal inputs. P1 checks continuity at
    // each decision. A missing paper execution candle must stop the tick.
    const expectedWarmup = (Math.floor(from / step) * step - begin) / step;
    const warmup = candles.length - actual;
    if ((tf === "4h" || tf === "15m") && warmup < expectedWarmup * 0.99) {
      throw new Error("Pemanasan Trend Surge " + tf + " " + exchange + " tidak lengkap (" + warmup + "/" + expectedWarmup + ").");
    }
    if (!candles.length || firstTs > from || lastTs + step !== end || missing > (paper ? 0 : expected * 0.01)) {
      const first = Number.isFinite(firstTs) ? iso(firstTs) : "tidak ada";
      const last = Number.isFinite(lastTs) ? iso(lastTs) : "tidak ada";
      throw new Error(
        "Data spot " + tf + " dari " + exchange + " tidak lengkap: " + actual + "/" + expected +
        " candle pada rentang, " + missing + " gap; candle pertama " + first + ", terakhir " + last + "."
      );
    }
    if (tf === "1d" && completeWeeks(candles.filter(c => c.timestamp + DAY <= from)).length < 50) {
      throw new Error("Data spot 1d " + exchange + " tidak mencakup 50 minggu lengkap sebelum awal backtest.");
    }
    if (missing) job.progress({ phase: "warn", pct: lastPct, message: missing + " candle " + tf + " kosong, tanpa pengisian sintetis." });
    inputs[key] = candles;
    dataInfo[tf] = { bars: actual, missing, warmup };
  }
  return { inputs, dataInfo };
}

function portfolioReport(result, { capital, capitalInput = null, from, until, marginModel = "linear", referencePrice = null }) {
  const trades = result.trades.map(t => ({
    date: iso(t.entryTime), openTime: iso(t.entryTime), closeTime: iso(t.closedAt),
    strategy: PROFILE.label, strategyKey: KEY, strategyLabel: PROFILE.label, winningComponent: KEY,
    profileId: PROFILE.profileId, tradeType: t.leg, component: t.leg, instrument: t.instrument,
    side: t.sign > 0 ? "LONG" : "SHORT", entry: t.entry, exit: t.exit, sl: t.stop, tp: t.target,
    size: t.q, sizeUnit: t.sizeUnit || (marginModel === "coin_m" ? "USD" : "base"),
    marginUnit: t.marginUnit || (marginModel === "coin_m" ? "BTC" : "USDT"),
    marginModel: t.marginModel || marginModel, pnlCurrency: t.pnlCurrency || (marginModel === "coin_m" ? "BTC" : "USDT"),
    grossPnl: t.gross, fee: t.fees, funding: -t.fund, fundingCost: t.fund,
    pnl: t.pnl, pnlPct: 100 * t.pnl / t.startingCash, result: t.pnl > 0 ? "win" : "loss",
    reason: t.why, exitReason: t.why, balance: t.balance, regime: t.phase,
    decisionTime: iso(t.decision), orderType: t.limit ? "LIMIT" : "MARKET",
  }));
  const precision = marginModel === "coin_m" ? 8 : 2;
  const { stats } = _computeTripleStats(trades, capital, precision);
  const equity = [{ date: iso(from), value: capital }, ...result.equity.map(row => ({
    date: iso(row.timestamp), value: row.balance, regime: row.phase,
  }))];
  const returns = equity.slice(1).map((row, i) => row.value / equity[i].value - 1);
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const sd = Math.sqrt(returns.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, returns.length - 1));
  const years = (until - from) / (365.25 * DAY);
  const ratio = result.balance / capital;
  Object.assign(stats, {
    initialCapital: capital.toFixed(precision),
    finalCapital: result.balance.toFixed(precision), totalReturn: ((ratio - 1) * 100).toFixed(2),
    realizedCapital: result.cash.toFixed(precision), unrealizedPnl: (result.balance - result.cash).toFixed(precision),
    totalFunding: trades.reduce((sum, t) => sum + t.funding, 0).toFixed(precision),
    maxDrawdown: (result.dd * 100).toFixed(2), drawdownAt: result.ddDate && iso(result.ddDate),
    cagr: years >= 1 ? ((Math.pow(ratio, 1 / years) - 1) * 100).toFixed(2) : null,
    sharpe: sd ? (Math.sqrt(365.25) * mean / sd).toFixed(2) : "0.00",
    halted: result.halt, exposurePct: (100 * result.exposure).toFixed(2),
  });
  return {
    trades, equity, stats, openPosition: result.open, pendingOrder: result.pending,
    marginModel, marginUnit: marginModel === "coin_m" ? "BTC" : "USDT",
    pnlCurrency: marginModel === "coin_m" ? "BTC" : "USDT",
    quantityUnit: marginModel === "coin_m" ? "USD" : "base",
    capitalInput, capitalInputCurrency: marginModel === "coin_m" ? "USD" : "USDT",
    referencePrice,
  };
}

async function runTrendSurgeJob(job, userId, opts, source) {
  const error = validateTrendRequest(opts);
  if (error) throw new Error(error);
  const start = Date.now();
  job.status = "running";
  const { capital = 1000, enableFees = true, enableSlippage = true } = opts;
  const marginModel = opts.marginModel || "coin_m";
  const { from, until } = dateRange(opts);
  const venue = source || await history.createSpotSource(userId, opts.exchangeType);
  const { inputs, dataInfo } = await loadTrendSurgeInputs(venue, from, until, job);
  if (job.aborted || job.abortController?.signal.aborted) throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
  job.progress({ phase: "compute", pct: 95, message: "Trend Surge · P4-55 · Spot + Intraday + Swing" });
  const referencePrice = history.portfolioOpeningPrice(inputs.bars, from);
  const ledgerCapital = marginModel === "coin_m" ? capital / referencePrice : capital;
  const options = { from, until, capital: ledgerCapital, enableFees, enableSlippage, marginModel };
  const result = runTrendSurge(inputs, options);
  job.done({
    ok: true, engine: "trend-surge-portfolio", mode: "Trend Surge · P4-55", profileId: PROFILE.profileId,
    strategyKey: KEY, symbol: opts.sym, dataInfo, dataStart: iso(from), dataEnd: iso(until),
    spotMarks: history.portfolioSpotMarks(inputs.bars, from, until, M5, referencePrice),
    entryTimeframe: "5m", htfTimeframe: "1d", entryBars: inputs.bars.length, htfBars: inputs.daily.length,
    exchange: venue.exchange, exchangeLabel: venue.exchange + " BTC price history · Bitget BTCUSD_CM Coin-M accounting",
    feeSchedule: { spotFeeRate: enableFees && marginModel !== "coin_m" ? PROFILE.spotFee : 0,
      funding: enableFees ? "Fixed P4-55 carry cost" : "Disabled",
      perpFeeRate: enableFees ? PROFILE.perpFee : 0, fundingRate8h: enableFees ? PROFILE.funding8h : 0,
      entrySlippage: enableSlippage ? PROFILE.entrySlip : 0, exitSlippage: enableSlippage ? PROFILE.exitSlip : 0 },
    ...portfolioReport(result, {
      ...options, capitalInput: capital, referencePrice,
    }), computeTimeMs: Date.now() - start,
  });
}

module.exports = { runTrendSurgeJob, validateTrendRequest, portfolioReport, loadTrendSurgeInputs };
