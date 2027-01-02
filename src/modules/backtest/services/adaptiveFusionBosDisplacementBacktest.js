"use strict";

const history = require("./HistoricalKlinesService");
const { readFundingHistory } = require("./breakoutStormBacktest");
const { validateBars } = require("../../../core/strategy-engine/ts/breakoutStorm");
const profile = require("../../../core/strategy-engine/ts/adaptiveFusionBosDisplacement");
const {
  KEY, LABEL, HOUR, FOUR_HOURS, DAY, PROFILE_ID, PROFILE, iso, assertNotCancelled,
  ema, wilderAtr, buildDailyExits, buildEntrySignals, simulate,
} = profile;
const ALLOWED_PARAMETERS = new Set(["capital", "profileId", "strategyDisplayName"]);

function dateRange(opts = {}) {
  const range = history.portfolioExecutionRange(opts);
  const from = Math.ceil(Number(range?.startMs) / HOUR) * HOUR;
  const until = Math.floor(Math.min(Number(range?.endMs) + 1, Date.now()) / HOUR) * HOUR;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) ||
      from < history.MIN_HISTORICAL_MS || from >= until) {
    throw new Error("Rentang Adaptive Fusion harus memiliki candle BTCUSDT mulai 1 Januari 2020.");
  }
  return { from, until };
}

function validateResearchRequest(opts = {}) {
  if (String(opts.strategyKey || "").toUpperCase() !== KEY) return null;
  const parameters = opts.parameters && typeof opts.parameters === "object" ? opts.parameters : {};
  if (String(opts.sym || "").toUpperCase() !== "BTCUSDT") {
    return "Adaptive Fusion hanya mendukung BTCUSDT.";
  }
  if (!Number.isFinite(Number(opts.capital ?? parameters.capital ?? 1000)) ||
      Number(opts.capital ?? parameters.capital ?? 1000) <= 0) {
    return "Modal backtest Adaptive Fusion harus lebih besar dari nol.";
  }
  if (parameters.profileId != null && parameters.profileId !== PROFILE_ID) {
    return `Profil Adaptive Fusion tidak dikenal. Gunakan ${PROFILE_ID}.`;
  }
  if (opts.entryTfOverride || opts.htfTfOverride || opts.grokGate || opts.ragGate ||
      Object.keys(parameters).some(name => !ALLOWED_PARAMETERS.has(name))) {
    return "Adaptive Fusion memakai aturan tetap; parameter entry, timeframe, TP/SL, dan gate manual tidak berlaku.";
  }
  return null;
}

async function readRange(source, timeframe, start, end, job, label) {
  const isPerpetual = source.market === "perpetual";
  const symbol = isPerpetual ? "BTC/USDT:USDT" : "BTC/USDT";
  const step = history.CANDLE_INTERVAL_MS[timeframe];
  if (!step) throw new Error(`Timeframe ${timeframe} tidak didukung untuk Adaptive Fusion.`);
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
        job?.progress?.({ phase: "fetch", pct, message: `Adaptive Fusion · ${source.exchange} ${source.market || "spot"} ${timeframe} · ${label}` });
      },
    });
    rows.push(...candles.filter(item => item.timestamp >= cursor && item.timestamp < next));
  }
  return rows.sort((a, b) => a.timestamp - b.timestamp);
}

async function runAdaptiveFusionBosDisplacementJob(job, userId, opts = {}, injectedSource) {
  const problem = validateResearchRequest(opts);
  if (problem) throw new Error(problem);
  const { from, until } = dateRange(opts);
  const capital = Number(opts.capital ?? opts.parameters?.capital ?? 1000);
  const marginModel = opts.marginModel || "coin_m";
  const enableFees = opts.enableFees !== false;
  const enableSlippage = !!opts.enableSlippage;
  // Match paper's indicator windows. No entries can occur before "from".
  const warmStart = Math.floor((from - 120 * DAY) / FOUR_HOURS) * FOUR_HOURS;
  const dailyStart = Math.floor((from - 400 * DAY) / DAY) * DAY;
  const source = injectedSource || await history.createSpotSource(userId, opts.exchangeType);
  const exchange = String(source.exchange || opts.exchangeType || "").toLowerCase();
  if (!history.SUPPORTED.has(exchange)) throw new Error("Pilih exchange Binance, Bitget, atau OKX untuk Adaptive Fusion.");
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
  job?.progress?.({ phase: "compute", pct: 92, message: "Adaptive Fusion · daily bias + 4h BOS/displacement" });
  const referencePrice = history.portfolioOpeningPrice(spotHours, from);
  const ledgerCapital = marginModel === "coin_m" ? capital / referencePrice : capital;
  const result = simulate({
    daily, fourHours, spotHours, perpHours, funding, from, until,
    capital: ledgerCapital, enableFees, enableSlippage, job, marginModel,
  });
  const report = {
    ok: true,
    engine: "adaptive-fusion-bos-displacement",
    mode: "Adaptive Fusion · Daily EMA bias + 4h BOS/displacement",
    profileId: PROFILE_ID,
    strategyKey: KEY,
    symbol: "BTCUSDT",
    dataStart: iso(from), dataEnd: iso(until),
    entryTimeframe: "4h", executionTimeframe: "1h", htfTimeframe: "1d",
    entryBars: fourHours.filter(row => row.timestamp >= from && row.timestamp < until).length,
    executionBars: spotHours.length, htfBars: daily.filter(row => row.timestamp < from).length,
    exchange,
    exchangeLabel: `${exchange} BTC price history · Bitget BTCUSD_CM Coin-M accounting`,
    dataInfo: {
      "1d": { bars: daily.filter(row => row.timestamp >= from && row.timestamp < until && !row.filled).length, warmup: daily.filter(row => row.timestamp < from && !row.filled).length, syntheticBars: daily.filter(row => row.filled).length },
      "4h": { bars: fourHours.filter(row => row.timestamp >= from && row.timestamp < until && !row.filled).length, warmup: fourHours.filter(row => row.timestamp < from && !row.filled).length, syntheticBars: fourHours.filter(row => row.filled).length },
      "1h": { bars: spotHours.filter(row => !row.filled).length, syntheticBars: spotHours.filter(row => row.filled).length, perpetualBars: perpHours.filter(row => !row.filled).length, perpetualSyntheticBars: perpHours.filter(row => row.filled).length, fundingEvents: funding.length, perpetualExchange: contract.exchange },
    },
    trades: result.trades,
    equity: result.equity,
    stats: result.stats,
    marginModel,
    marginUnit: marginModel === "coin_m" ? "BTC" : "USDT",
    pnlCurrency: marginModel === "coin_m" ? "BTC" : "USDT",
    quantityUnit: marginModel === "coin_m" ? "USD" : "base",
    capitalInput: capital,
    capitalInputCurrency: marginModel === "coin_m" ? "USD" : "USDT",
    referencePrice,
    spotMarks: history.portfolioSpotMarks(spotHours, from, until, HOUR, referencePrice),
    fixedProfile: true,
    feeSchedule: {
      spotFeeRate: enableFees && marginModel !== "coin_m" ? PROFILE.spotFee : 0,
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
