"use strict";

/**
 * SSOT for walkforward tmp/ dir presets used by seed + VPS deploy scripts.
 * Maps six independent AF / MD components → tmp/<prefix>-{scalping|intraday|swing}-walkforward
 */

const TRADE_TYPE_SLUGS = ["scalping", "intraday", "swing"];

/** Prefix slug per strategy (matches scripts/walkforward/lib/runWalkforwardMain.js OUT_PREFIX) */
const STRATEGY_PREFIX = Object.freeze({
  SMART_MONEY_CONCEPTS: "smc",
  WYCKOFF: "wyckoff",
  VOLUME_SPREAD_ANALYSIS: "vsa",
  MEAN_REVERSION: "mr",
  SUPPLY_AND_DEMAND: "snd",
  STATISTICAL_ARBITRAGE: "sa",
});

const LIVE_PREFIXES = Object.values(STRATEGY_PREFIX);

const PRESET_PREFIXES = Object.freeze({
  "all-live": LIVE_PREFIXES,
  "seed-all": LIVE_PREFIXES,
  af: ["smc", "wyckoff", "vsa"],
  md: ["mr", "snd", "sa"],
  smc: ["smc"],
  wyckoff: ["wyckoff"],
  vsa: ["vsa"],
  mr: ["mr"],
  snd: ["snd"],
  sa: ["sa"],
});

/** CLI flag → preset key */
const FLAG_TO_PRESET = Object.freeze({
  "--all-live": "all-live",
  "--seed-all": "all-live",
  "--af-all": "af",
  "--md-all": "md",
  "--smc-all": "smc",
  "--wyckoff-all": "wyckoff",
  "--vsa-all": "vsa",
  "--mr-all": "mr",
  "--snd-all": "snd",
  "--sa-all": "sa",
});

function dirsForPrefixes(prefixes, repoRelative = true) {
  const base = repoRelative ? "tmp/" : "";
  return prefixes.flatMap((p) =>
    TRADE_TYPE_SLUGS.map((t) => `${base}${p}-${t}-walkforward`)
  );
}

function presetToDirs(presetKey, repoRelative = true) {
  const prefixes = PRESET_PREFIXES[presetKey];
  if (!prefixes) return null;
  return dirsForPrefixes(prefixes, repoRelative);
}

function presetToBasenames(presetKey) {
  return presetToDirs(presetKey, true).map((d) => d.replace(/^tmp\//, ""));
}

/**
 * Collect unique tmp basenames from CLI argv (flags + --dir=tmp/foo-walkforward).
 * @param {string[]} argv
 * @returns {string[]}
 */
function collectBasenamesFromArgv(argv) {
  const seen = new Set();
  for (const arg of argv) {
    const presetKey = FLAG_TO_PRESET[arg];
    if (presetKey) {
      for (const b of presetToBasenames(presetKey)) seen.add(b);
      continue;
    }
    if (arg.startsWith("--dir=")) {
      let rel = arg.slice(6).replace(/\\/g, "/");
      rel = rel.replace(/^\.\//, "").replace(/^tmp\//, "");
      seen.add(rel.replace(/\/$/, ""));
    }
  }
  if (seen.size === 0) {
    for (const b of presetToBasenames("smc")) seen.add(b);
  }
  return [...seen].sort();
}

/**
 * Collect repo-relative tmp paths for seed script.
 * @param {string[]} argv
 * @returns {string[]}
 */
function collectDirsFromArgv(argv) {
  return collectBasenamesFromArgv(argv).map((b) => `tmp/${b}`);
}

module.exports = {
  TRADE_TYPE_SLUGS,
  STRATEGY_PREFIX,
  LIVE_PREFIXES,
  PRESET_PREFIXES,
  FLAG_TO_PRESET,
  dirsForPrefixes,
  presetToDirs,
  presetToBasenames,
  collectBasenamesFromArgv,
  collectDirsFromArgv,
};
