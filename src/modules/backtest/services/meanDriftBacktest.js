"use strict";

const history = require("./HistoricalKlinesService");
const { readFundingHistory } = require("./breakoutStormBacktest");
const { validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");
const { PROFILE, HOUR, DAY, simulateMeanDriftR3, calculateStats } = require("../../../core/strategy-engine/ts/meanDriftR3");

const KEY = PROFILE.name;
const PROFILE_ID = PROFILE.id;
const LABEL = PROFILE.label;
const PROFILE_HISTORY_START = Date.parse("2017-08-17T00:00:00.000Z");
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
    throw new Error("Rentang Mean Drift R3 harus berada setelah 17 Agustus 2017 dan memiliki candle BTCUSDT tertutup.");
  }
  return { from, until };
}

function validateMeanDriftRequest(opts = {}) {
  if (String(opts.strategyKey || "").trim().toUpperCase() !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  const symbol = String(opts.sym || "").toUpperCase();
  const capital = Number(opts.capital ?? parameters.capital ?? 1000);
  if (symbol !== "BTCUSDT") return "Mean Drift R3 hanya mendukung BTCUSDT.";
  if (!Number.isFinite(capital) || capital <= 0) return "Modal backtest Mean Drift harus lebih besar dari nol.";
  if (parameters.profileId != null && parameters.profileId !== PROFILE_ID) {
    return `Profil Mean Drift tidak dikenal. Gunakan ${PROFILE_ID}.`;
  }
  if (parameters.selectedComponents != null && (!Array.isArray(parameters.selectedComponents)
      || parameters.selectedComponents.some(key => key !== KEY))) {
    return "Mean Drift R3 menerima satu strategi tanpa komponen tambahan.";
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate
      || Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Mean Drift R3 memakai aturan tetap. Parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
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
    component: item.side === 1 ? "Daily trend + 4h pullback" : "Daily downtrend + 4h retest",
    instrument: item.side === 1 ? "spot" : "linear_perpetual",
    side: item.side === 1 ? "LONG" : "SHORT",
    entry: item.entry,
    initialEntry: item.entry,
    exit: item.exit,
    sl: item.stop,
    size: item.qty,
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
    mean: item.mean,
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
  // Keep the fixed BTCUSDT profile on one public market-data source so tests
  // and paper mode use the same candles regardless of a user's order venue.
  const source = injectedSource || await history.createSpotSource(userId, "binance");
  const exchange = String(source.exchange || "binance").toLowerCase();
  if (!history.SUPPORTED.has(exchange)) throw new Error("Pilih exchange Binance, Bitget, atau OKX untuk Mean Drift.");
  job.status = "running";

  const warmStart = Math.max(PROFILE_HISTORY_START, Math.floor((requestedFrom - 120 * DAY) / DAY) * DAY);
  const contractStart = Math.max(Date.parse("2020-01-01T00:00:00.000Z"), requestedFrom);
  const contract = history.createBinancePerpetualSource();
  const [spotRaw, perpetualRaw] = await Promise.all([
    readRange(source, "1h", warmStart, until, job, "4h signal + 1h execution"),
    readRange(contract, "1h", contractStart, until, job, "perpetual short execution"),
  ]);
  assertNotCancelled(job);
  const firstSpot = spotRaw.find(row => Number.isFinite(row.timestamp));
  if (!firstSpot) throw new Error("Data historis Binance BTCUSDT spot kosong untuk Mean Drift.");
  const streamStart = Math.ceil(firstSpot.timestamp / DAY) * DAY;
  // The daily slow EMA needs 100 completed bars before entries are allowed.
  const from = Math.max(requestedFrom, streamStart + 100 * DAY);
  if (from >= until) throw new Error("Data historis belum cukup untuk pemanasan EMA100 Mean Drift.");
  const spotHours = validateMeanDriftBars(spotRaw.filter(row => row.timestamp >= streamStart), streamStart, until, "Mean Drift spot 1h");
  const perpHours = validateMeanDriftBars(perpetualRaw, contractStart, until, "Mean Drift perpetual 1h");
  const funding = enableFees ? await readFundingHistory(contract.exchange, contractStart, until, perpHours, job) : [];
  assertNotCancelled(job);

  job?.progress?.({ phase: "compute", pct: 92, message: "Mean Drift · R3 · daily trend + 4h mean retest" });
  const result = simulateMeanDriftR3({ spotHours, perpHours, funding }, {
    from, until, capital, enableFees, enableSlippage,
  });
  const trades = result.trades.map(reportTrade);
  const equity = result.equity.map(row => ({ date: iso(row.timestamp), value: row.balance }));
  const stats = calculateStats(result.trades, result.equity, capital, from, until);
  const report = {
    ok: true,
    engine: "mean-drift-portfolio",
    mode: "Mean Drift · EMA20/100 1d + EMA20/ATR14 4h",
    strategyKey: KEY,
    profileId: PROFILE_ID,
    symbol: "BTCUSDT",
    dataStart: iso(from),
    dataEnd: iso(until),
    entryTimeframe: "4h",
    executionTimeframe: "1h",
    htfTimeframe: "1d",
    entryBars: Math.ceil((until - from) / (4 * HOUR)),
    executionBars: spotHours.filter(row => row.timestamp >= from && !row.filled).length,
    htfBars: spotHours.filter(row => row.timestamp < from && !row.filled).length,
    exchange,
    exchangeLabel: `${exchange} spot + Binance perpetual BTCUSDT`,
    historyCoverage: "Binance BTCUSDT spot mulai 17 Agustus 2017; Binance perpetual/funding mulai 1 Januari 2020. Periode efektif juga menyertakan pemanasan EMA100.",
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
      "4h": { bars: Math.ceil((until - from) / (4 * HOUR)) },
      "1d": { bars: Math.ceil((until - from) / DAY) },
    },
    trades,
    equity,
    stats,
    openPosition: null,
    fixedProfile: true,
    researchCaveat: "R3 adalah hasil riset eksploratif yang memakai ulang evaluasi R1; statistik historis bukan jaminan hasil ke depan.",
    feeSchedule: {
      spotFeeRate: enableFees ? PROFILE.spotFee : 0,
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
  MAX_MEAN_DRIFT_SYNTHETIC_GAP,
  dateRange,
  validateMeanDriftBars,
  validateMeanDriftRequest,
  readRange,
  reportTrade,
  runMeanDriftBacktestJob,
};
