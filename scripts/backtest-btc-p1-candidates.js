#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { parseArgs } = require("node:util");
const { loadCandles, utcDate } = require("./backtest-btc-p1");
const { buildSignals, DAY, H4 } = require("../src/modules/research/services/btcP1Signals");
const {
  CANDIDATE_CONFIGS, buildP1CandidateSignals,
} = require("../src/modules/research/services/btcP1Candidates");
const { replayBook, M5 } = require("../src/modules/research/services/btcP1Book");
const { M15, P1, INTRADAY, COSTS, USD_PER_CONTRACT } = require("../src/core/strategy-engine/ts/btcP1");
const { toCsv } = require("../src/shared/csv/tradeExportCsv");

const BASELINE = "baseline";
const CANDIDATES = Object.freeze(Object.keys(CANDIDATE_CONFIGS));

function writeCsv(file, records) {
  const columns = Object.keys(records[0] || {}).map(key => [key, key]);
  fs.writeFileSync(file, toCsv(records, columns) + "\n", { flag: "wx" });
}

function candidateSignalRows(signals) {
  return signals.map(signal => ({
    decision: signal.decision,
    leg: signal.leg,
    side: signal.side ?? null,
    breakoutKey: signal.breakoutKey ?? null,
    unavailable: signal.unavailable === true,
    filterReason: signal.filterReason ?? null,
    strength: signal.strength ?? null,
    adx: signal.adx ?? null,
    volumeRatio: signal.volumeRatio ?? null,
    breakoutBodyAtr: signal.breakoutBodyAtr ?? null,
    breakoutExtensionAtr: signal.breakoutExtensionAtr ?? null,
  }));
}

function usage() {
  return "npm run research:btc-p1-candidates -- --dir <OHLCV> --symbol BTCUSD|BTCUSDT --from YYYY-MM-DD --until YYYY-MM-DD --out <new-directory> [--equity-btc N] [--stress]";
}

function loadInputs(dir, symbol, from, until) {
  const inputs = {};
  const audit = {};
  for (const [key, timeframe, interval] of [
    ["daily", "1d", DAY], ["h4", "4h", H4], ["m15", "15m", M15], ["bars", "5m", M5],
  ]) {
    const buffer = fs.readFileSync(path.join(dir, symbol + "_" + timeframe + ".json"));
    const parsed = loadCandles(path.join(dir, symbol + "_" + timeframe + ".json"), interval, from, until);
    inputs[key] = parsed.bars;
    audit[timeframe] = {
      ...parsed.audit,
      sourceSha256: createHash("sha256").update(buffer).digest("hex"),
    };
  }
  return { inputs, audit };
}

function runCandidateBacktests({ inputs, from, until, initialBtc, costs }) {
  const baselineSignals = buildSignals(inputs);
  const candidates = new Map([[BASELINE, {
    config: { candidateId: "BTC_P1_BASELINE_V1", status: "REFERENCE_ONLY" },
    signals: baselineSignals,
  }]]);
  for (const key of CANDIDATES) {
    candidates.set(key, {
      config: CANDIDATE_CONFIGS[key],
      signals: buildP1CandidateSignals(inputs, key),
    });
  }
  const results = new Map();
  for (const [key, candidate] of candidates) {
    const book = replayBook({
      bars: inputs.bars, signals: candidate.signals, from, until, initialBtc, costs,
    });
    const baseline = results.get(BASELINE)?.book;
    results.set(key, {
      ...candidate,
      book,
      comparison: baseline ? {
        deltaBtc: book.summary.equityBtc - baseline.summary.equityBtc,
        deltaReturn: book.summary.returnBtc - baseline.summary.returnBtc,
        deltaMaxDD: book.summary.maxDD - baseline.summary.maxDD,
        deltaLongestUnderwaterDays:
          book.summary.longestUnderwaterDays - baseline.summary.longestUnderwaterDays,
      } : null,
    });
  }
  return results;
}

function main() {
  const { values } = parseArgs({ options: {
    dir: { type: "string" }, symbol: { type: "string" }, from: { type: "string" },
    until: { type: "string" }, out: { type: "string" },
    "equity-btc": { type: "string", default: "0.08290353584160688" },
    stress: { type: "boolean", default: false }, help: { type: "boolean", default: false },
  } });
  if (values.help) {
    console.log(usage());
    return;
  }
  if (!values.dir || !values.out || !["BTCUSD", "BTCUSDT"].includes(values.symbol)) {
    throw new RangeError("Provide OHLCV directory, output directory and BTCUSD or BTCUSDT symbol");
  }
  if (fs.existsSync(values.out)) throw new Error("Output already exists. Use a new directory.");
  const from = utcDate(values.from);
  const until = utcDate(values.until);
  const initialBtc = Number(values["equity-btc"]);
  if (from >= until || !Number.isFinite(initialBtc) || initialBtc <= 0) {
    throw new RangeError("Invalid period or BTC starting balance");
  }
  const { inputs, audit } = loadInputs(values.dir, values.symbol, from, until);
  const costs = values.stress ? COSTS.stress : COSTS.base;
  const results = runCandidateBacktests({ inputs, from, until, initialBtc, costs });
  const report = {
    mode: "OFFLINE_ONLY",
    unit: "BTC",
    symbol: values.symbol,
    from: values.from,
    untilExclusive: values.until,
    initialBtc,
    stress: values.stress,
    contractUsd: USD_PER_CONTRACT,
    costs,
    profiles: { intraday: INTRADAY, swing: P1 },
    audit,
    candidates: {},
  };
  fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  fs.mkdirSync(values.out);
  for (const [key, result] of results) {
    const name = key.replace(/[^a-z0-9-]/gi, "-");
    report.candidates[key] = {
      candidateId: result.config.candidateId,
      status: result.config.status,
      config: result.config,
      summary: result.book.summary,
      comparisonToBaseline: result.comparison,
      candidateSignalCount: result.signals.filter(signal => !signal.unavailable).length,
      filteredSignalCount: result.signals.filter(signal => signal.filterReason).length,
    };
    for (const type of ["orders", "trades", "daily"]) {
      writeCsv(path.join(values.out, name + "-" + type + ".csv"), result.book[type]);
    }
    writeCsv(path.join(values.out, name + "-signals.csv"), candidateSignalRows(result.signals));
  }
  fs.writeFileSync(
    path.join(values.out, "summary.json"),
    JSON.stringify(report, null, 2) + "\n",
    { flag: "wx" },
  );
  console.table([...results].map(([candidate, result]) => ({
    candidate,
    trades: result.book.summary.n,
    returnBtcPct: result.book.summary.returnBtc * 100,
    maxDdPct: result.book.summary.maxDD * 100,
    longestUnderwaterDays: result.book.summary.longestUnderwaterDays,
    deltaBtc: result.comparison?.deltaBtc ?? 0,
  })));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { CANDIDATES, runCandidateBacktests, loadInputs, candidateSignalRows };
