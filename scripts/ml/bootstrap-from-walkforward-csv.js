#!/usr/bin/env node
"use strict";

/**
 * bootstrap-from-walkforward-csv.js — Offline ML bootstrap from walk-forward exports.
 *
 * Builds data/ml-engine-dataset.json when staging DB is unavailable locally.
 *
 * Usage:
 *   node scripts/ml/bootstrap-from-walkforward-csv.js
 *   node scripts/ml/bootstrap-from-walkforward-csv.js --dir=tmp/smc-swing-walkforward
 *   node scripts/ml/bootstrap-from-walkforward-csv.js \
 *     --dir=tmp/smc-scalping-walkforward \
 *     --dir=tmp/smc-intraday-walkforward \
 *     --dir=tmp/smc-swing-walkforward
 *   node scripts/ml/bootstrap-from-walkforward-csv.js --smc-all
 *   node scripts/ml/bootstrap-from-walkforward-csv.js --wyckoff-all
 *   node scripts/ml/bootstrap-from-walkforward-csv.js --smc-wyckoff
 * npm: ml:bootstrap-walkforward
 */

const fs = require("fs");
const path = require("path");
const FeatureEngineer = require("#modules/ml/domain/FeatureEngineer.js");
const { trendFollowingFeatures } = require("#modules/ml/domain/trendFollowingFeatures.js");
const { ML_ENGINE_DATASET_PATH, REPO_ROOT } = require("#modules/ml/constants/modelPaths.js");

const SMC_ALL_DIRS = [
  "tmp/smc-scalping-walkforward",
  "tmp/smc-intraday-walkforward",
  "tmp/smc-swing-walkforward",
];

const WYCKOFF_ALL_DIRS = [
  "tmp/wyckoff-scalping-walkforward",
  "tmp/wyckoff-intraday-walkforward",
  "tmp/wyckoff-swing-walkforward",
];

function parseArgs() {
  const out = {
    dirs: [],
    output: ML_ENGINE_DATASET_PATH,
    strictTf: false,
    min: 20,
    preset: null,
  };
  for (const arg of process.argv.slice(2)) {
    if (arg === "--smc-all") out.preset = "smc";
    else if (arg === "--wyckoff-all") out.preset = "wyckoff";
    else if (arg === "--smc-wyckoff") out.preset = "smc-wyckoff";
    else if (arg.startsWith("--dir=")) out.dirs.push(path.resolve(REPO_ROOT, arg.slice(6)));
    else if (arg.startsWith("--output=")) out.output = path.resolve(REPO_ROOT, arg.slice(9));
    else if (arg === "--require-tf-features") out.strictTf = true;
    else if (arg.startsWith("--min=")) out.min = parseInt(arg.slice(6), 10);
  }
  if (out.preset === "smc") {
    out.dirs = SMC_ALL_DIRS.map((d) => path.join(REPO_ROOT, d));
  } else if (out.preset === "wyckoff") {
    out.dirs = WYCKOFF_ALL_DIRS.map((d) => path.join(REPO_ROOT, d));
  } else if (out.preset === "smc-wyckoff") {
    out.dirs = [...SMC_ALL_DIRS, ...WYCKOFF_ALL_DIRS].map((d) => path.join(REPO_ROOT, d));
  } else if (out.dirs.length === 0) {
    out.dirs = [path.join(REPO_ROOT, "tmp/smc-scalping-walkforward")];
  }
  return out;
}

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function loadCsv(filePath) {
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const headers = parseCsvLine(lines[0].replace(/^\uFEFF/, ""));
  return lines.slice(1).map((ln) => {
    const vals = parseCsvLine(ln);
    const row = {};
    headers.forEach((h, i) => { row[h] = vals[i] ?? ""; });
    return row;
  });
}

function num(v, fallback = null) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

function csvRowToEntryContext(row) {
  const graded = num(row["Graded Score"], row.Strategy === "TREND_FOLLOWING" ? null : 50);
  const htfAdx = num(row["HTF ADX"], num(row["Weekly ADX"]));
  const side = String(row.Side || "LONG").toUpperCase();
  const entryPrice = num(row["Entry Price"]);
  const strategyKey = row.Strategy || "SMART_MONEY_CONCEPTS";
  const isTf = strategyKey === "TREND_FOLLOWING";
  const rsi = num(row["Entry RSI"], num(row.RSI));
  const plannedRR = num(row["Planned R:R"], num(row["Profile Planned R:R"], num(row["Planned RR"])));
  const volumeRatio = num(row["Volume Ratio"]);

  return {
    capturedAt:       row["Decision Time"] || row["Open Time"],
    entryPrice,
    missing: [],
    confidenceScore:  graded,
    entryConfidence:  graded,
    signalQuality:    graded,
    bosScore:         Math.min(100, num(row["Conf Sweep"], 0) * 25),
    chochScore:       Math.min(100, num(row["Conf Disp %"], 0) * 100),
    fvgScore:         Math.min(100, num(row["Conf FVG"], 0) * 100),
    liquidityScore:   Math.min(100, num(row["Sweep Strength"], 0) * 20),
    votingScore:      graded,
    atr:              num(row.ATR, 0),
    atrPct:           entryPrice > 0 ? +((num(row.ATR, 0) / entryPrice) * 100).toFixed(4) : 0,
    adxValue:         htfAdx,
    plannedRR,
    rsi:              rsi ?? (isTf ? null : 50),
    bbWidth:          num(row["BB Width"], 0),
    volumeRatio:      volumeRatio ?? (isTf ? null : 1),
    fundingRate:      num(row["Funding Rate At Entry"]),
    strategyKey,
    tradeType:        row["Trade Type"] || row.Component || "Scalping",
    pairTier:         "LIQUID",
    leverage:         1,
    regime:           htfAdx != null && htfAdx > 25 ? "trend_up" : "ranging",
    ...(isTf ? trendFollowingFeatures({
      entryPrice, atr: num(row.ATR), adxValue: htfAdx, rsi, plannedRR, volumeRatio, side,
      dailyRegime: row["Daily Regime"],
    }) : {}),
    htfRegime:        side === "LONG" ? "trending_up" : "trending_down",
    source:           "walkforward-csv",
  };
}

function findTradeCsvFiles(rootDir) {
  if (!fs.existsSync(rootDir)) return [];
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name === "trades.csv") files.push(full);
    }
  };
  walk(rootDir);
  return files.sort();
}

function main() {
  const { dirs, min, output, strictTf } = parseArgs();
  const csvFiles = [];
  const missing = [];
  for (const dir of dirs) {
    const found = findTradeCsvFiles(dir);
    if (found.length === 0) missing.push(dir);
    else csvFiles.push(...found);
  }
  csvFiles.sort();

  if (csvFiles.length === 0) {
    console.error(`[bootstrap-walkforward] No trades.csv under: ${dirs.join(", ")}`);
    console.error("[bootstrap-walkforward] Run walk-forward export first (scripts/walkforward/smart-money-concepts/*).");
    process.exit(1);
  }
  if (missing.length) {
    console.warn(`[bootstrap-walkforward] No CSV in: ${missing.map((d) => path.relative(REPO_ROOT, d)).join(", ")}`);
  }

  const fe = new FeatureEngineer();
  const samples = [];
  const seen = new Set();
  let skipped = 0;
  let dupes = 0;
  let incompleteTf = 0;

  for (const csvPath of csvFiles) {
    const rows = loadCsv(csvPath);
    for (const row of rows) {
      if (row.Result !== "win" && row.Result !== "loss") { skipped++; continue; }
      try {
        const tradeId = row.ID || `${row.Symbol}-${row["Open Time"]}-${row.Side}`;
        const dedupeKey = `${tradeId}|${path.relative(REPO_ROOT, csvPath)}`;
        if (seen.has(dedupeKey)) { dupes++; continue; }
        seen.add(dedupeKey);

        const entryContext = csvRowToEntryContext(row);
        if (!Number.isFinite(Date.parse(entryContext.capturedAt))) { skipped++; continue; }
        if (entryContext.missing.length) {
          incompleteTf++;
          if (strictTf) { skipped++; continue; }
        }
        const closedAt = row["Label Available At"] || row["Close Time"] || null;
        if (strictTf && entryContext.strategyKey === "TREND_FOLLOWING" && (!row["Decision Time"] || !row["Label Available At"])) {
          skipped++;
          continue;
        }
        if (closedAt && !(Date.parse(closedAt) >= Date.parse(entryContext.capturedAt))) { skipped++; continue; }
        const features = fe.buildFeatureVector(entryContext, {
          strategyKey: entryContext.strategyKey,
          symbol:      row.Symbol || "BTCUSDT",
          side:        row.Side || "LONG",
        });
        samples.push({
          features:  Array.from(features),
          label:     row.Result === "win" ? 1 : 0,
          timestamp: entryContext.capturedAt,
          closedAt,
          missingFeatures: entryContext.missing,
          profileId: row["Profile ID"] || null,
          tradeId,
          sourceFile: path.relative(REPO_ROOT, csvPath),
        });
      } catch {
        skipped++;
      }
    }
  }

  // Stable chronological order for walk-forward splits
  samples.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  if (incompleteTf) console.warn("[bootstrap-walkforward] Incomplete TF feature snapshots:", incompleteTf);

  const sourceDirs = dirs.map((d) => path.relative(REPO_ROOT, d));
  console.log(`[bootstrap-walkforward] Dirs: ${sourceDirs.join(", ")}`);
  console.log(`[bootstrap-walkforward] CSV files: ${csvFiles.length}, samples: ${samples.length}, skipped: ${skipped}, dupes: ${dupes}`);

  if (samples.length < min) {
    console.error(`[bootstrap-walkforward] Need >= ${min} samples, got ${samples.length}`);
    process.exit(1);
  }

  const dataDir = path.dirname(output);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(output, JSON.stringify({
    incompleteTf,
    generatedAt: new Date().toISOString(),
    source:      "walkforward-csv-merged",
    sourceDirs,
    tradeCount:  samples.length,
    samples,
  }, null, 2));

  console.log(`[bootstrap-walkforward] Dataset saved: ${output}`);
  if (output === ML_ENGINE_DATASET_PATH) console.log("[bootstrap-walkforward] Next: npm run ml:train-win-predictor");
}

if (require.main === module) main();
module.exports = { csvRowToEntryContext, loadCsv };
