"use strict";

const { PROFILE, HOUR, DAY, validateBars, simulateBreakoutStorm } = require("../../../core/strategy-engine/ts/breakoutStorm");
const history = require("./HistoricalKlinesService");
const { withExchangeGate } = require("../../../infrastructure/exchange/exchangeRateGate");

const iso = timestamp => new Date(timestamp).toISOString();
const KEY = PROFILE.name;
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
  if (parameters.selectedComponents != null && (!Array.isArray(parameters.selectedComponents) || parameters.selectedComponents.some(key => key !== KEY))) {
    return "Pilihan komponen Breakout Storm tidak valid.";
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate ||
      Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Breakout Storm R3-A memakai profil tetap; parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
  }
  return null;
}

function dateRange(opts = {}) {
  const range = history.portfolioExecutionRange(opts);
  const from = Math.ceil((range?.startMs ?? NaN) / DAY) * DAY;
  const until = Math.floor(Math.min((range?.endMs ?? NaN) + 1, Date.now()) / DAY) * DAY;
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

async function readRange(source, timeframe, start, end, job, label) {
  const perpetual = source.market === "perpetual";
  const symbol = perpetual ? "BTC/USDT:USDT" : "BTC/USDT";
  const step = timeframe === "1d" ? DAY : HOUR;
  const rows = [];
  const chunkBars = Math.min(timeframe === "1d" ? 4_000 : 20_000, Math.max(1, Math.floor(history.MAX_BARS)));
  const chunkMs = chunkBars * step;
  const [base, weight] = perpetual ? [72, 17] : timeframe === "1d" ? [0, 10] : [10, 62];
  for (let cursor = start; cursor < end; cursor += chunkMs) {
    assertNotCancelled(job);
    const next = Math.min(cursor + chunkMs, end);
    const candles = await source.read(symbol, timeframe, cursor, next - 1, {
      abortSignal: job?.abortController?.signal,
      retryPartial: true,
      onProgress: (loaded, total) => {
        if (!total) return;
        const pct = base + Math.floor(weight * (cursor - start + loaded * step) / (end - start));
        job?.progress?.({ phase: "fetch", pct, message: `Breakout Storm · ${source.exchange} ${source.market || "spot"} ${timeframe} · ${label}` });
      },
    });
    rows.push(...candles.filter(item => item.timestamp >= cursor && item.timestamp < next));
  }
  return rows.sort((a, b) => a.timestamp - b.timestamp);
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
      // CCXT keeps Binance's reported mark price in the raw funding event.
      const mark = Number(row.markPrice ?? row.info?.markPrice);
      const markPrice = Number.isFinite(mark) && mark > 0 ? mark : Number(candle?.open);
      if (!Number.isFinite(markPrice) || markPrice <= 0) {
        throw new Error(`Harga funding ${exchange} BTCUSDT tidak tersedia pada ${iso(timestamp)}.`);
      }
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

function buildReport(result, { from, until, exchange, dataInfo, enableFees, enableSlippage,
  marginModel = "linear", capitalInput = null, referencePrice = null }) {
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
    component: item.side > 0 ? (marginModel === "coin_m" ? "Coin-M long breakout" : "Spot breakout") : "Bear breakdown short",
    instrument: item.instrument,
    side: item.side > 0 ? "LONG" : "SHORT",
    entry: item.entry,
    initialEntry: item.initialEntry,
    exit: item.exit,
    sl: item.stop,
    size: item.qty,
    sizeUnit: item.sizeUnit || (marginModel === "coin_m" ? "USD" : "base"),
    marginUnit: item.marginUnit || (marginModel === "coin_m" ? "BTC" : "USDT"),
    marginModel: item.marginModel || marginModel,
    pnlCurrency: item.pnlCurrency || (marginModel === "coin_m" ? "BTC" : "USDT"),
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
    exchangeLabel: `${exchange} BTC price history · Bitget BTCUSD_CM Coin-M accounting`,
    dataInfo,
    trades,
    equity,
    stats: result.stats,
    marginModel,
    marginUnit: marginModel === "coin_m" ? "BTC" : "USDT",
    pnlCurrency: marginModel === "coin_m" ? "BTC" : "USDT",
    quantityUnit: marginModel === "coin_m" ? "USD" : "base",
    capitalInput,
    capitalInputCurrency: marginModel === "coin_m" ? "USD" : "USDT",
    referencePrice,
    fundingEventsApplied: result.fundingEventsApplied,
    openPosition: result.openPosition,
    feeSchedule: {
      spotFeeRate: enableFees && marginModel !== "coin_m" ? PROFILE.spotFee : 0,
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
  const daily = await readRange(source, "1d", dailyStart, dailyEnd, job, "warm-up + simulasi");
  const spotHours = await readRange(source, "1h", from, until, job, "simulasi");
  // R3 uses Binance BTCUSDT perpetuals for short fills and funding on every
  // spot venue. Keeping this leg fixed makes Bitget/OKX spot comparisons use
  // the same short contract and carry series as the research.
  const contract = history.createBinancePerpetualSource();
  const perpHours = await readRange(contract, "1h", from, until, job, "simulasi");
  // Fail before funding if a re-fetch still leaves an unsafe gap. Only the
  // simulator may synthesize a small gap, never the cache or funding prices.
  if (perpHours.length < (until - from) / HOUR) {
    validateBars(perpHours, HOUR, from, until, "perpetual 1h", { fillSparseGaps: true });
  }
  const funding = enableFees
    ? await readFundingHistory(contract.exchange, from, until, perpHours, job)
    : [];
  assertNotCancelled(job);

  job.progress({ phase: "compute", pct: 92, message: "Breakout Storm · R3-A · Daily signals + adaptive ATR" });
  const referencePrice = history.portfolioOpeningPrice(spotHours, from);
  const marginModel = opts.marginModel || "coin_m";
  const ledgerCapital = marginModel === "coin_m" ? capital / referencePrice : capital;
  const result = simulateBreakoutStorm({ daily, spotHours, perpHours, funding }, {
    from, until, capital: ledgerCapital, enableFees, enableSlippage, marginModel,
  });
  const { dailySyntheticBars, spotHourlySyntheticBars, perpetualHourlySyntheticBars } = result.dataQuality;
  const spotBars = spotHours.filter(item => !item.filled).length;
  const dataInfo = {
    "1d": {
      bars: daily.filter(item => item.timestamp >= from && !item.filled).length,
      warmup: daily.filter(item => item.timestamp < from && !item.filled).length,
      missing: dailySyntheticBars,
      syntheticBars: dailySyntheticBars,
    },
    "1h": {
      bars: spotBars,
      warmup: 0,
      missing: spotHourlySyntheticBars + perpetualHourlySyntheticBars,
      spotBars,
      spotSyntheticBars: spotHourlySyntheticBars,
      perpetualBars: perpHours.length,
      perpetualSyntheticBars: perpetualHourlySyntheticBars,
      fundingEvents: funding.length,
      perpetualExchange: contract.exchange,
      marginModel,
      marginUnit: marginModel === "coin_m" ? "BTC" : "USDT",
      pnlCurrency: marginModel === "coin_m" ? "BTC" : "USDT",
      quantityUnit: marginModel === "coin_m" ? "USD" : "base",
      capitalInput: capital,
      capitalInputCurrency: marginModel === "coin_m" ? "USD" : "USDT",
      referencePrice,
    },
  };
  const report = buildReport(result, {
    from, until, exchange, dataInfo, enableFees, enableSlippage,
    marginModel, capitalInput: capital, referencePrice,
  });
  report.spotMarks = history.portfolioSpotMarks(spotHours, from, until, HOUR, referencePrice);
  report.computeTimeMs = Date.now() - startTime;
  job.done(report);
  return report;
}

module.exports = { runBreakoutStormJob, validateBreakoutStormRequest, dateRange, readFundingHistory, buildReport };
