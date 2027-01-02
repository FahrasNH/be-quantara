"use strict";

const history = require("./HistoricalKlinesService");
const { readFundingHistory } = require("./breakoutStormBacktest");
const { validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");
const { PROFILE, HOUR, DAY, simulateMeanDriftR5, calculateStats } = require("../../../core/strategy-engine/ts/meanDriftR5");

const KEY = PROFILE.name;
const PROFILE_ID = PROFILE.id;
const LABEL = PROFILE.label;
const PROFILE_HISTORY_START = Date.parse("2017-08-17T00:00:00.000Z");
const SIGNAL_WARMUP_DAYS = 400;
const SIGNAL_MINIMUM_DAYS = 101;
// Some early Binance BTC spot history contains a multi-day hole. Keep this
// exception local to Mean Drift and bounded; the shared validator remains
// strict for every other strategy.
const MAX_MEAN_DRIFT_SYNTHETIC_GAP = 168;
const ALLOWED_PARAMETERS = new Set(["capital", "profileId", "selectedComponents", "strategyDisplayName"]);
const iso = timestamp => new Date(timestamp).toISOString();

function validateMeanDriftBars(rows, start, until, name) {
  return validateBars(rows, HOUR, start, until, name, {
    fillSparseGaps: true,
    maxConsecutiveSyntheticBars: MAX_MEAN_DRIFT_SYNTHETIC_GAP,
  });
}

function dateRange(opts = {}) {
  // The generic picker still offers a simulated 500-bar preset. This fixed
  // portfolio has no synthetic-candle path, so map it to real market data.
  const requestedPeriod = String(opts.periodId || "").toLowerCase();
  const periodId = requestedPeriod === "500" ? "3m" : requestedPeriod;
  const range = history.periodToRange(periodId, opts.customStart, opts.customEnd);
  const rawStart = periodId === "max"
    ? PROFILE_HISTORY_START
    : Number(range?.startMs);
  const from = Math.ceil(rawStart / DAY) * DAY;
  const until = Math.floor(Math.min(Number(range?.endMs) + 1, Date.now()) / DAY) * DAY;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < PROFILE_HISTORY_START || from >= until) {
    throw new Error("Rentang Mean Drift R5 harus berada setelah 17 Agustus 2017 dan memiliki candle BTCUSDT tertutup.");
  }
  return { from, until };
}

function validateMeanDriftRequest(opts = {}) {
  if (String(opts.strategyKey || "").trim().toUpperCase() !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  const symbol = String(opts.sym || "").toUpperCase();
  const capital = Number(opts.capital ?? parameters.capital ?? 1000);
  if (symbol !== "BTCUSDT") return "Mean Drift R5 hanya mendukung BTCUSDT.";
  if (!Number.isFinite(capital) || capital <= 0) return "Modal backtest Mean Drift harus lebih besar dari nol.";
  if (parameters.profileId != null && parameters.profileId !== PROFILE_ID) {
    return `Profil Mean Drift tidak dikenal. Gunakan ${PROFILE_ID}.`;
  }
  if (parameters.selectedComponents != null && (!Array.isArray(parameters.selectedComponents)
      || parameters.selectedComponents.some(key => key !== KEY))) {
    return "Mean Drift R5 menerima satu strategi tanpa komponen tambahan.";
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate
      || Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Mean Drift R5 memakai aturan tetap. Parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
  }
  return null;
}

function assertNotCancelled(job) {
  if (job?.aborted || job?.abortController?.signal?.aborted) {
    throw Object.assign(new Error("Backtest cancelled"), { code: "CANCELLED" });
  }
}

async function readRange(source, timeframe, start, end, job, label) {
  const perpetual = source.market === "perpetual";
  const symbol = perpetual ? "BTC/USDT:USDT" : "BTC/USDT";
  const step = history.CANDLE_INTERVAL_MS[timeframe];
  if (!step) throw new Error(`Timeframe ${timeframe} tidak didukung untuk Mean Drift.`);
  const chunkBars = Math.min(20_000, history.MAX_BARS);
  const chunkMs = chunkBars * step;
  const rows = [];
  for (let cursor = start; cursor < end; cursor += chunkMs) {
    assertNotCancelled(job);
    const next = Math.min(cursor + chunkMs, end);
    const candles = await source.read(symbol, timeframe, cursor, next - 1, {
      abortSignal: job?.abortController?.signal,
      retryPartial: true,
      onProgress: (loaded, total) => {
        if (!total) return;
        const pct = Math.min(88, Math.round(8 + 80 * (cursor - start + loaded * step) / (end - start)));
        job?.progress?.({ phase: "fetch", pct, message: `Mean Drift · ${source.exchange} ${source.market || "spot"} ${timeframe} · ${label}` });
      },
    });
    rows.push(...candles.filter(item => item.timestamp >= cursor && item.timestamp < next));
  }
  return rows.sort((a, b) => a.timestamp - b.timestamp);
}

function reportTrade(item) {
  const coinM = item.marginModel === "coin_m";
  return {
    date: iso(item.entryTime),
    openTime: iso(item.entryTime),
    closeTime: iso(item.closedAt),
    strategy: LABEL,
    strategyKey: KEY,
    strategyLabel: LABEL,
    winningComponent: KEY,
    profileId: PROFILE_ID,
    tradeType: "Swing",
    component: item.side === 1 ? "Daily trend + ATR momentum" : "Daily downtrend + ATR momentum",
    instrument: coinM ? "coin_m_perpetual" : (item.side === 1 ? "spot" : "linear_perpetual"),
    side: item.side === 1 ? "LONG" : "SHORT",
    entry: item.entry,
    initialEntry: item.entry,
    exit: item.exit,
    sl: item.stop,
    size: item.qty,
    sizeUnit: coinM ? "USD" : "base",
    marginUnit: coinM ? "BTC" : "USDT",
    marginModel: item.marginModel || "linear",
    pnlCurrency: coinM ? "BTC" : "USDT",
    grossPnl: item.gross,
    fee: item.fees,
    funding: item.fund,
    fundingCost: -item.fund,
    pnl: item.pnl,
    pnlPct: item.before > 0 ? item.pnl / item.before * 100 : 0,
    result: item.pnl > 0 ? "win" : "loss",
    reason: item.reason,
    exitReason: item.reason,
    balance: item.balance,
    atr: item.atr,
    mean: item.priorEma,
    riskBudget: item.before * PROFILE.risk,
  };
}

async function runMeanDriftBacktestJob(job, userId, opts = {}, injectedSource) {
  const problem = validateMeanDriftRequest(opts);
  if (problem) throw new Error(problem);
  const startedAt = Date.now();
  const { from: requestedFrom, until } = dateRange(opts);
  const capital = Number(opts.capital ?? opts.parameters?.capital ?? 1000);
  const enableFees = opts.enableFees !== false;
  const enableSlippage = opts.enableSlippage !== false;
  const marginModel = opts.marginModel || "coin_m";
  // Keep the fixed BTCUSDT profile on one public market-data source so tests
  // and paper mode use the same candles regardless of a user's order venue.
  const source = injectedSource || await history.createSpotSource(userId, "binance");
  const exchange = String(source.exchange || "binance").toLowerCase();
  if (!history.SUPPORTED.has(exchange)) throw new Error("Pilih exchange Binance, Bitget, atau OKX untuk Mean Drift.");
  job.status = "running";

  const warmStart = Math.max(PROFILE_HISTORY_START, Math.floor((requestedFrom - SIGNAL_WARMUP_DAYS * DAY) / DAY) * DAY);
  const contractStart = Math.max(Date.parse("2020-01-01T00:00:00.000Z"), requestedFrom);
  const contract = history.createBinancePerpetualSource();
  const [spotRaw, perpetualRaw] = await Promise.all([
    readRange(source, "1h", warmStart, until, job, "1d signal + 1h execution"),
    readRange(contract, "1h", contractStart, until, job, "perpetual short execution"),
  ]);
  assertNotCancelled(job);
  const firstSpot = spotRaw.find(row => Number.isFinite(row.timestamp));
  if (!firstSpot) throw new Error("Data historis Binance BTCUSDT spot kosong untuk Mean Drift.");
  const streamStart = Math.ceil(firstSpot.timestamp / DAY) * DAY;
  // R5 needs 100 completed closes plus the following daily close to form its first signal.
  const from = Math.max(requestedFrom, streamStart + SIGNAL_MINIMUM_DAYS * DAY);
  if (from >= until) throw new Error("Data historis belum cukup untuk pemanasan SMA100 Mean Drift R5.");
  const spotHours = validateMeanDriftBars(spotRaw.filter(row => row.timestamp >= streamStart), streamStart, until, "Mean Drift spot 1h");
  const perpHours = until > contractStart
    ? validateMeanDriftBars(perpetualRaw, contractStart, until, "Mean Drift perpetual 1h")
    : [];
  const funding = enableFees && until > contractStart
    ? await readFundingHistory(contract.exchange, contractStart, until, perpHours, job)
    : [];
  assertNotCancelled(job);

  job?.progress?.({ phase: "compute", pct: 92, message: "Mean Drift · R5 · daily ATR momentum + 1h stop" });
  const referencePrice = history.portfolioOpeningPrice(spotHours, from);
  const ledgerCapital = marginModel === "coin_m" ? capital / referencePrice : capital;
  const result = simulateMeanDriftR5({ spotHours, perpHours, funding }, {
    from, until, capital: ledgerCapital,
    enableFees, enableSlippage, marginModel,
  });
  const trades = result.trades.map(reportTrade);
  const equity = result.equity.map(row => ({ date: iso(row.timestamp), value: row.balance }));
  const stats = calculateStats(result.trades, result.equity, ledgerCapital, from, until, marginModel === "coin_m" ? 8 : 2);
  const report = {
    ok: true,
    engine: "mean-drift-portfolio",
    mode: "Mean Drift · EMA30/SMA100 1d + ATR14 momentum + 1h stop",
    strategyKey: KEY,
    profileId: PROFILE_ID,
    symbol: "BTCUSDT",
    dataStart: iso(from),
    dataEnd: iso(until),
    spotMarks: history.portfolioSpotMarks(spotHours, from, until, HOUR, referencePrice),
    entryTimeframe: "1d",
    executionTimeframe: "1h",
    htfTimeframe: "1d",
    entryBars: Math.ceil((until - from) / DAY),
    executionBars: spotHours.filter(row => row.timestamp >= from && !row.filled).length,
    htfBars: spotHours.filter(row => row.timestamp < from && !row.filled).length,
    exchange,
    exchangeLabel: `${exchange} BTC price history · Bitget BTCUSD_CM Coin-M accounting`,
    historyCoverage: "Binance BTCUSDT spot mulai 17 Agustus 2017; Binance perpetual/funding mulai 1 Januari 2020. Periode efektif menyertakan pemanasan SMA100 dan EMA30.",
    dataInfo: {
      "1h": {
        bars: spotHours.filter(row => row.timestamp >= from && !row.filled).length,
        warmup: spotHours.filter(row => row.timestamp < from && !row.filled).length,
        syntheticBars: spotHours.filter(row => row.filled).length,
        perpetualBars: perpHours.filter(row => !row.filled).length,
        perpetualSyntheticBars: perpHours.filter(row => row.filled).length,
        fundingEvents: funding.length,
        perpetualExchange: contract.exchange,
      },
      "1d": { bars: Math.ceil((until - from) / DAY) },
    },
    trades,
    equity,
    stats,
    marginModel,
    marginUnit: marginModel === "coin_m" ? "BTC" : "USDT",
    pnlCurrency: marginModel === "coin_m" ? "BTC" : "USDT",
    quantityUnit: marginModel === "coin_m" ? "USD" : "base",
    capitalInput: capital,
    capitalInputCurrency: marginModel === "coin_m" ? "USD" : "USDT",
    referencePrice,
    openPosition: null,
    fixedProfile: true,
    researchCaveat: "R5 dipilih setelah meninjau hasil riset periode yang sama; statistik ini eksploratif dan bukan hasil evaluasi independen atau jaminan masa depan.",
    feeSchedule: {
      spotFeeRate: enableFees && marginModel !== "coin_m" ? PROFILE.spotFee : 0,
      perpFeeRate: enableFees ? PROFILE.perpFee : 0,
      funding: enableFees ? "Historical Binance funding" : "Disabled",
      entrySlippage: enableSlippage ? PROFILE.entrySlip : 0,
      exitSlippage: enableSlippage ? PROFILE.exitSlip : 0,
      chargesApplied: enableFees || enableSlippage,
    },
    computeTimeMs: Date.now() - startedAt,
  };
  job.done(report);
  return report;
}

module.exports = {
  KEY,
  LABEL,
  PROFILE_ID,
  PROFILE,
  PROFILE_HISTORY_START,
  SIGNAL_WARMUP_DAYS,
  SIGNAL_MINIMUM_DAYS,
  MAX_MEAN_DRIFT_SYNTHETIC_GAP,
  dateRange,
  validateMeanDriftBars,
  validateMeanDriftRequest,
  readRange,
  reportTrade,
  runMeanDriftBacktestJob,
};
