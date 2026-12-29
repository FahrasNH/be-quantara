#!/usr/bin/env node
"use strict";

// File-only research entry point. No dotenv, database, trading API or model writes.
const fs = require("node:fs");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { createHash } = require("node:crypto");
const { evaluateP1 } = require("../src/modules/research/services/btcP1Shadow");
const { M5 } = require("../src/modules/research/services/btcP1Book");
const { DAY, H4 } = require("../src/modules/research/services/btcP1Signals");
const { M15, P1, INTRADAY, CONTROL, COSTS, USD_PER_CONTRACT } = require("../src/core/strategy-engine/ts/btcP1");
const { toCsv } = require("../src/shared/csv/tradeExportCsv");

function loadCandles(file, interval, from, until) {
  const buffer = fs.readFileSync(file);
  const raw = JSON.parse(buffer);
  if (!Array.isArray(raw)) throw new Error("Expected an array of OHLCV bars");
  let offGrid = 0, gaps = 0, previous = -Infinity, zeroVolume = 0;
  const bars = [];
  for (const c of raw) {
    const { timestamp, open, high, low, close, volume } = c;
    if (!Number.isSafeInteger(timestamp) || timestamp <= previous ||
        ![open, high, low, close, volume].every(Number.isFinite) ||
        low <= 0 || high < Math.max(open, close) || low > Math.min(open, close) || volume < 0) {
      throw new Error("Invalid OHLCV or non-increasing timestamp in " + file + " at " + timestamp);
    }
    previous = timestamp;
    if (timestamp + interval > until) continue;
    if (timestamp % interval) { offGrid++; continue; }
    if (bars.length && timestamp - bars.at(-1).timestamp !== interval) gaps++;
    if (!volume) zeroVolume++;
    bars.push(c);
  }
  if (!bars.length || bars[0].timestamp > from || bars.at(-1).timestamp + interval < until) {
    throw new Error("Requested range not covered by " + file);
  }
  return { bars, audit: {
    file: path.basename(file), sha256: createHash("sha256").update(buffer).digest("hex"),
    rows: bars.length, first: bars[0].timestamp, last: bars.at(-1).timestamp, offGrid, gaps, zeroVolume,
  } };
}

function writeCsv(file, records) {
  const columns = Object.keys(records[0] || {}).map(key => [key, key]);
  fs.writeFileSync(file, toCsv(records, columns) + "\n", { flag: "wx" });
}

function utcDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Expected UTC YYYY-MM-DD");
  const t = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== value) throw new Error("Invalid date");
  return t;
}

async function main() {
  const { values } = parseArgs({ options: {
    dir: { type: "string" }, symbol: { type: "string", default: "BTCUSDT" },
    from: { type: "string" }, until: { type: "string" }, out: { type: "string" },
    "equity-btc": { type: "string", default: "0.08290353584160688" },
    stress: { type: "boolean", default: false }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run research:btc-p1 -- --dir <OHLCV> --from YYYY-MM-DD --until YYYY-MM-DD --out <new-directory> [--symbol BTCUSD|BTCUSDT] [--equity-btc N] [--stress]");
    return;
  }
  const { dir, symbol, out, stress } = values;
  if (!dir || !out || !["BTCUSD", "BTCUSDT"].includes(symbol)) throw new Error("Provide dir, new out directory and BTC symbol");
  if (fs.existsSync(out)) throw new Error("Output already exists. Use a new directory.");
  const from = utcDate(values.from), until = utcDate(values.until);
  const initialBtc = Number(values["equity-btc"]);
  if (from >= until || !Number.isFinite(initialBtc) || initialBtc <= 0) throw new Error("Invalid period or BTC capital");
  const inputs = {}, audit = {};
  for (const [key, tf, interval] of [["daily", "1d", DAY], ["h4", "4h", H4], ["m15", "15m", M15], ["bars", "5m", M5]]) {
    const data = loadCandles(path.join(dir, symbol + "_" + tf + ".json"), interval, from, until);
    inputs[key] = data.bars;
    audit[tf] = data.audit;
  }
  if (Object.values(audit).some(x => x.gaps || x.offGrid)) console.warn("OHLCV gaps detected. Inspect the audit in summary.json.");
  const result = await evaluateP1({ ...inputs, initialBtc, from, until, stress });
  const report = {
    mode: "OFFLINE_ONLY", unit: "BTC", symbol, from: values.from, untilExclusive: values.until,
    stress, costs: stress ? COSTS.stress : COSTS.base, contractUsd: USD_PER_CONTRACT,
    profiles: [INTRADAY, CONTROL, P1], audit, folds: result.folds, comparison: result.comparison,
  };
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.mkdirSync(out);
  for (const name of ["control", "core", "filtered"]) {
    const book = result[name];
    report[name] = { ...book.summary, open: book.open };
    for (const key of ["orders", "trades", "daily"]) writeCsv(path.join(out, name + "-" + key + ".csv"), book[key]);
  }
  fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  console.table(["control", "core", "filtered"].map(book => ({ book, ...result[book].summary })));
  console.log("Shadow EV", report.comparison);
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { loadCandles, utcDate };
