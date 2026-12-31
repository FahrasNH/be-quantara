"use strict";

const { PROFILE, HOUR, DAY, simulateBreakoutStorm } = require("../../../core/strategy-engine/ts/breakoutStorm");
const history = require("./HistoricalKlinesService");
const { withExchangeGate } = require("../../../infrastructure/exchange/exchangeRateGate");

const iso = timestamp => new Date(timestamp).toISOString();
const KEY = PROFILE.name;
const PERPETUAL_EXCHANGE = "binance";
const ALLOWED_PARAMETERS = new Set(["capital", "profileId", "selectedComponents", "strategyDisplayName"]);

function validateBreakoutStormRequest(opts = {}) {
  const key = String(opts.strategyKey || "").trim().toUpperCase();
  if (key !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  if (opts.sym !== "BTCUSDT") return "Breakout Storm R3-A hanya mendukung BTCUSDT.";
  if (!Number.isFinite(opts.capital ?? 1000) || (opts.capital ?? 1000) <= 0) return "Modal backtest Breakout Storm harus lebih besar dari nol.";
  if (parameters.profileId != null && parameters.profileId !== PROFILE.profileId) {
    return `Profil Breakout Storm tidak dikenal. Gunakan ${PROFILE.profileId}.`;
  }
  if (parameters.selectedComponents != null && !Array.isArray(parameters.selectedComponents)) {
    return "Pilihan komponen Breakout Storm tidak valid.";
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate ||
      Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Breakout Storm R3-A memakai profil tetap; parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
  }
  return null;
}

function dateRange(opts = {}) {
  const range = history.periodToRange(opts.periodId, opts.customStart, opts.customEnd);
  const from = Math.ceil((range?.startMs ?? NaN) / DAY) * DAY;
  const until = Math.floor(((range?.endMs ?? NaN) + 1) / DAY) * DAY;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) ||
      from < history.MIN_HISTORICAL_MS || from >= until) {
    throw new Error("Rentang backtest Breakout Storm harus memiliki minimal satu candle harian tertutup mulai 1 Januari 2020.");
  }
  return { from, until };
}

function assertNotCancelled(job) {
  if (job?.aborted || job?.abortController?.signal.aborted) {
    throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
  }
}

async function readSpotRange(source, timeframe, start, end, job, label) {
  const step = timeframe === "1d" ? DAY : HOUR;
  const rows = [];
  const chunkBars = timeframe === "1d" ? 4_000 : 20_000;
  const chunkMs = chunkBars * step;
  for (let cursor = start; cursor < end; cursor += chunkMs) {
    assertNotCancelled(job);
    const next = Math.min(cursor + chunkMs, end);
    const candles = await source.read("BTC/USDT", timeframe, cursor, next - 1, {
      abortSignal: job?.abortController?.signal,
      onProgress: (loaded, total) => {
        if (!total) return;
        const pct = Math.min(90, Math.floor(80 * (cursor - start + loaded * step) / (end - start)));
        job?.progress?.({ phase: "fetch", pct, message: `Breakout Storm · ${source.exchange} spot ${timeframe} · ${label}` });
      },
    });
    rows.push(...candles.filter(item => item.timestamp >= cursor && item.timestamp < next));
  }
  return rows.sort((a, b) => a.timestamp - b.timestamp);
}

async function readPerpetualRange(userId, exchange, from, until, job) {
  assertNotCancelled(job);
  job?.progress?.({ phase: "fetch", pct: 72, message: `Breakout Storm · ${exchange} perpetual 1h` });
  const payload = await history.fetchHistoricalKlines(userId, {
    symbol: "BTCUSDT",
    timeframe: "1h",
    start: iso(from),
    end: iso(until - 1),
    allowClamp: true,
    exchangeType: exchange,
    abortSignal: job?.abortController?.signal,
    onProgress: (loaded, total) => {
      if (!total) return;
      job?.progress?.({ phase: "fetch", pct: Math.min(89, 72 + Math.floor(17 * loaded / total)),
        message: `Breakout Storm · ${exchange} perpetual 1h · ${loaded}/${total}` });
    },
  });
  if (!payload?.candles?.length) throw new Error(`Data perpetual BTCUSDT 1h ${exchange} kosong.`);
  return payload;
}

async function readFundingHistory(exchange, start, end, perpCandles, job) {
  const client = history.getPublicClient(exchange);
  if (typeof client.fetchFundingRateHistory !== "function") {
    throw new Error(`Exchange ${exchange} tidak menyediakan endpoint riwayat funding untuk Breakout Storm.`);
  }
  const symbol = "BTC/USDT:USDT";
  const limit = exchange === "binance" ? 1000 : 100;
  const perpByHour = new Map(perpCandles.map(item => [item.timestamp, item]));
  const eventsByTime = new Map();
  let cursor = start;
  let pages = 0;
  while (cursor < end && pages < 500) {
    assertNotCancelled(job);
    let page;
    try {
      page = await withExchangeGate(exchange, () => client.fetchFundingRateHistory(symbol, cursor, limit,
        exchange === "binance" ? { endTime: end - 1 } : {}));
    } catch (error) {
      throw new Error(`Gagal mengambil riwayat funding ${exchange} BTCUSDT: ${error.message || error}`);
    }
    pages++;
    const rows = Array.isArray(page) ? page : [];
    if (!rows.length) break;
    let latest = cursor - 1;
    for (const row of rows) {
      const timestamp = Number(row.timestamp);
      const fundingRate = Number(row.fundingRate ?? row.rate);
      if (!Number.isSafeInteger(timestamp) || timestamp < start || timestamp >= end || !Number.isFinite(fundingRate)) continue;
      const candle = perpByHour.get(Math.floor(timestamp / HOUR) * HOUR);
      const markPrice = Number(row.markPrice) > 0 ? Number(row.markPrice) : Number(candle?.open);
      if (!(markPrice > 0)) continue;
      eventsByTime.set(timestamp, { timestamp, fundingRate, markPrice });
      latest = Math.max(latest, timestamp);
    }
    if (latest < cursor || rows.length < limit) break;
    cursor = latest + 1;
  }
  if (pages >= 500) throw new Error(`Riwayat funding ${exchange} melewati batas halaman backtest.`);
  const events = [...eventsByTime.values()].sort((a, b) => a.timestamp - b.timestamp);
  if (!events.length) throw new Error(`Riwayat funding BTCUSDT ${exchange} tidak tersedia pada periode ini.`);
  return events;
}

function buildReport(result, { capital, from, until, exchange, dataInfo, enableFees, enableSlippage }) {
  const trades = result.trades.map(item => ({
    date: iso(item.entryTime),
    openTime: iso(item.entryTime),
    closeTime: iso(item.closedAt),
    strategy: PROFILE.label,
    strategyKey: KEY,
    strategyLabel: PROFILE.label,
    winningComponent: KEY,
    profileId: PROFILE.profileId,
    tradeType: "Swing",
    component: item.instrument === "spot" ? "Spot breakout" : "Bear breakdown short",
    instrument: item.instrument,
    side: item.side > 0 ? "LONG" : "SHORT",
    entry: item.entry,
    initialEntry: item.initialEntry,
    exit: item.exit,
    sl: item.stop,
    size: item.qty,
    grossPnl: item.gross,
    fee: item.fee,
    funding: item.funding,
    fundingCost: -item.funding,
    pnl: item.pnl,
    pnlPct: item.before ? 100 * item.pnl / item.before : 0,
    result: item.pnl > 0 ? "win" : "loss",
    reason: item.reason,
    exitReason: item.reason,
    balance: item.balance,
    regime: item.regime,
    volumeRatio: item.volumeRatio,
    atr: item.atr,
    atrRatio: item.atrRatio,
    adaptiveAtrMultiple: item.atrMultiple,
    riskBudget: item.riskBudget,
    confirmed: item.confirmed,
    fundingEvents: item.fundingEvents,
  }));
  const equity = result.equity.map(row => ({ date: iso(row.timestamp), value: row.balance, regime: row.regime }));
  return {
    ok: true,
    engine: "breakout-storm-portfolio",
    mode: "Breakout Storm · R3-A Adaptive ATR",
    profileId: PROFILE.profileId,
    strategyKey: KEY,
    dataStart: iso(from),
    dataEnd: iso(until),
    entryTimeframe: "1d",
    executionTimeframe: "1h",
    entryBars: dataInfo["1d"].bars,
    executionBars: dataInfo["1h"].bars,
    htfBars: dataInfo["1d"].warmup,
    exchange,
    exchangeLabel: `${exchange} spot + Binance perpetual BTCUSDT`,
    dataInfo,
    trades,
    equity,
    stats: result.stats,
    fundingEventsApplied: result.fundingEventsApplied,
    openPosition: result.openPosition,
    feeSchedule: {
      spotFeeRate: enableFees ? PROFILE.spotFee : 0,
      perpFeeRate: enableFees ? PROFILE.perpFee : 0,
      funding: enableFees ? "Historical Binance funding" : "Disabled",
      entrySlippage: enableSlippage ? PROFILE.entrySlippage : 0,
      exitSlippage: enableSlippage ? PROFILE.exitSlippage : 0,
      chargesApplied: !!enableFees || !!enableSlippage,
    },
  };
}

async function runBreakoutStormJob(job, userId, opts = {}, injectedSource) {
  const problem = validateBreakoutStormRequest(opts);
  if (problem) throw new Error(problem);
  const startTime = Date.now();
  job.status = "running";
  const { capital = 1000, enableFees = true, enableSlippage = true } = opts;
  const { from, until } = dateRange(opts);
  const source = injectedSource || await history.createSpotSource(userId, opts.exchangeType);
  const exchange = String(source.exchange || opts.exchangeType || "").toLowerCase();
  if (!history.SUPPORTED.has(exchange)) throw new Error("Pilih exchange Binance, Bitget, atau OKX untuk Breakout Storm.");

  const dailyStart = from - 400 * DAY;
  const dailyEnd = until;
  const daily = await readSpotRange(source, "1d", dailyStart, dailyEnd, job, "warm-up + simulasi");
  const spotHours = await readSpotRange(source, "1h", from, until, job, "simulasi");
  // R3 uses Binance BTCUSDT perpetuals for short fills and funding on every
  // spot venue. Keeping this leg fixed makes Bitget/OKX spot comparisons use
  // the same short contract and carry series as the research.
  const perpPayload = await readPerpetualRange(userId, PERPETUAL_EXCHANGE, from, until, job);
  const perpHours = perpPayload.candles;
  const funding = enableFees
    ? await readFundingHistory(PERPETUAL_EXCHANGE, from, until, perpHours, job)
    : [];
  assertNotCancelled(job);

  const dataInfo = {
    "1d": {
      bars: daily.filter(item => item.timestamp >= from && !item.filled).length,
      warmup: daily.filter(item => item.timestamp < from && !item.filled).length,
      missing: 0,
    },
    "1h": {
      bars: spotHours.filter(item => !item.filled).length,
      warmup: 0,
      missing: Number(perpPayload.gapsFilled || 0),
      spotBars: spotHours.filter(item => !item.filled).length,
      perpetualBars: perpPayload.realBars ?? perpHours.length,
      fundingEvents: funding.length,
      perpetualExchange: PERPETUAL_EXCHANGE,
    },
  };
  job.progress({ phase: "compute", pct: 92, message: "Breakout Storm · R3-A · Daily signals + adaptive ATR" });
  const result = simulateBreakoutStorm({ daily, spotHours, perpHours, funding }, {
    from, until, capital, enableFees, enableSlippage,
  });
  dataInfo["1d"].syntheticBars = result.dataQuality.dailySyntheticBars;
  dataInfo["1h"].spotSyntheticBars = result.dataQuality.spotHourlySyntheticBars;
  dataInfo["1h"].perpetualSyntheticBars = result.dataQuality.perpetualHourlySyntheticBars;
  const report = buildReport(result, { capital, from, until, exchange, dataInfo, enableFees, enableSlippage });
  report.computeTimeMs = Date.now() - startTime;
  job.done(report);
  return report;
}

module.exports = { runBreakoutStormJob, validateBreakoutStormRequest, dateRange, readFundingHistory, buildReport };
