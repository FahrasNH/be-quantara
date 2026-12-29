#!/usr/bin/env node
"use strict";

// Offline-only P1.3 denomination and P1.4 choppy mean-reversion experiments.
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { utcDate } = require("./backtest-btc-p1");
const { loadInputs } = require("./backtest-btc-p1-candidates");
const { runP13P14 } = require("../src/modules/research/services/btcP1Experiments");
const { P1, INTRADAY, COSTS, USD_PER_CONTRACT } = require("../src/core/strategy-engine/ts/btcP1");
const { M5 } = require("../src/modules/research/services/btcP1Book");
const { toCsv } = require("../src/shared/csv/tradeExportCsv");

function writeCsv(file, records) {
  const columns = Object.keys(records[0] || {}).map(key => [key, key]);
  fs.writeFileSync(file, toCsv(records, columns) + "\n", { flag: "wx" });
}

function signalRows(signals) {
  return signals.map(signal => ({
    decision: signal.decision,
    leg: signal.leg,
    side: signal.side ?? null,
    status: signal.status ?? null,
    close: signal.close ?? null,
    mean: signal.mean ?? null,
    zScore: signal.zScore ?? null,
    dailyStrength: signal.dailyStrength ?? null,
    sourceClosedAt: signal.sourceClosedAt ?? null,
    dayClosedAt: signal.dayClosedAt ?? null,
  }));
}

function usage() {
  return "npm run research:btc-p1-sizing-choppy -- --dir <OHLCV> --symbol BTCUSD|BTCUSDT --from YYYY-MM-DD --until YYYY-MM-DD --out <new-directory> [--equity-btc N] [--stress]";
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
  if (Object.values(audit).some(item => item.gaps || item.offGrid)) {
    console.warn("OHLCV gaps or off-grid bars detected. Inspect audit in summary.json before interpreting results.");
  }
  const costs = values.stress ? COSTS.stress : COSTS.base;
  const result = runP13P14({ inputs, from, until, initialBtc, costs });
  const report = {
    mode: "OFFLINE_ONLY",
    status: result.metadata.status,
    unit: "BTC",
    symbol: values.symbol,
    from: values.from,
    untilExclusive: values.until,
    initialBtc,
    stress: values.stress,
    baselineContractUsd: USD_PER_CONTRACT,
    costs,
    profiles: { intraday: INTRADAY, swing: P1 },
    metadata: result.metadata,
    audit,
    baseline: { summary: result.baseline.summary },
    sizing: {},
    p1WithChoppy: {
      summary: result.p1WithChoppy.summary,
      comparisonToBaseline: result.choppyComparison,
      choppySignalCount: result.choppySignals.length,
    },
  };
  fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
  fs.mkdirSync(values.out);

  for (const [contractUsd, item] of Object.entries(result.sizing)) {
    const name = "denomination-" + contractUsd + "usd";
    report.sizing[contractUsd] = {
      summary: item.book.summary,
      belowMinimum: item.belowMinimum,
      comparisonTo100Usd: item.comparisonTo100Usd,
    };
    for (const type of ["orders", "trades", "daily"]) {
      writeCsv(path.join(values.out, name + "-" + type + ".csv"), item.book[type]);
    }
  }
  for (const type of ["orders", "trades", "daily"]) {
    writeCsv(path.join(values.out, "baseline-" + type + ".csv"), result.baseline[type]);
    writeCsv(path.join(values.out, "p1-with-choppy-" + type + ".csv"), result.p1WithChoppy[type]);
  }
  writeCsv(path.join(values.out, "choppy-signals.csv"), signalRows(result.choppySignals));
  fs.writeFileSync(
    path.join(values.out, "summary.json"),
    JSON.stringify(report, null, 2) + "\n",
    { flag: "wx" },
  );

  console.table([
    { experiment: "baseline-$100", ...result.baseline.summary },
    ...Object.entries(result.sizing).map(([contractUsd, item]) => ({
      experiment: "denomination-$" + contractUsd,
      ...item.book.summary,
      belowMinimum: item.belowMinimum,
    })),
    { experiment: "P1 + choppy", ...result.p1WithChoppy.summary },
  ]);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { signalRows, usage };
