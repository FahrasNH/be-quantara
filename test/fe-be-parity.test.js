/**
 * FE ↔ BE parity guardrail for strategy constants that are intentionally mirrored
 * in fe-bot-trading (ESM, Vite aliases).
 *
 * The BE repo is usually checked out standalone (e.g. CI); when the sibling
 * fe-bot-trading checkout is missing this test skips cleanly. In the monorepo
 * workspace it loads the real FE modules through the FE alias loader and
 * compares them against the BE SSOT.
 *
 * Run: node test/fe-be-parity.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert/strict");
const { execFileSync } = require("child_process");

const FE_DIR = path.resolve(__dirname, "../../fe-bot-trading");
const FE_MARKER = path.join(FE_DIR, "src/utils/tierStrategyMap.js");

if (!fs.existsSync(FE_MARKER)) {
  console.log("⏭  fe-be-parity.test.js skipped — sibling fe-bot-trading checkout not present");
  process.exit(0);
}

const FE_PROBE = `
import * as tsm from "./src/utils/tierStrategyMap.js";
import * as norm from "./src/utils/strategyKeyNormalizer.js";
import * as st from "./src/constants/strategySupportedTypes.js";
import * as fmt from "./src/utils/strategyReasonFormatters.js";
import * as csv from "./src/utils/tradeExportCsv.js";
const strategies = ["SMART_MONEY_CONCEPTS","WYCKOFF","VOLUME_SPREAD_ANALYSIS","TREND_SURGE","TREND_FOLLOWING","MARKET_STRUCTURE","AUCTION_MARKET_THEORY","MEAN_REVERSION","SUPPLY_AND_DEMAND","STATISTICAL_ARBITRAGE","BREAKOUT_RETEST","ICT_STYLE_TRADING","LIQUIDATION_SQUEEZE"];
const meta = { side: "LONG", rsi: 28, volumeRatio: 1.8, relVol: 1.8, sweep: true, sweepSide: "SSL", sweepStrength: 2.2, fvg: true, fvgSizeAtr: 0.8, displacementAtr: 1.4, bos: true, choch: true, htfTrend: "BULLISH", confidence: 82, reg: "BALANCE", adx: 18, bbWidth: 0.8, rsiVal: 28, vwapDev: -1.6, zScore: -2.1, squeezeWidth: 0.6, breakoutVolume: 1.9, retestDepth: 0.35, rejectionWick: 0.55, consolidationBars: 28, spring: { detected: true, depthAtr: 0.4 }, stopVolume: true, effortResult: true, htfAlign: true, structure: "HH/HL", vwapReclaim: true, auctionEdge: true, killZone: "LONDON", liquidityRaid: true, oiSpike: true };
const exitKeys = ["TP","TP1","TP2","SL","TRAILING_STOP","TIME_STOP","MANUAL","EMERGENCY_STOP","PARTIAL_TP","BREAK_EVEN"];
const formatters = {
  exitLabels: fmt.EXIT_REASON_LABELS,
  exits: Object.fromEntries(exitKeys.map(k => [k, fmt.formatExitReason(k)])),
  entries: Object.fromEntries(strategies.map(k => [k, fmt.resolveEntryReasons(k, meta)])),
};
const aliases = [
  "AF_SMC","AF_WYCKOFF","AF_VSA","TS_TF","TS_MS","TS_VP","MD_MR","MD_SD","MD_SA",
  "BS_BR","BS_ICT","BS_LS","ADAPTIVE_FUSION","TREND_SURGE","MEAN_DRIFT","BREAKOUT_STORM",
  "SAC","TF","TM","MR","BR"
];
console.log(JSON.stringify({
  packageStrategies: tsm.TIER_PACKAGE_STRATEGIES,
  tierComponents: tsm.TIER_PACKAGE_COMPONENTS,
  supported: st.STRATEGY_SUPPORTED_TYPES,
  aliases: Object.fromEntries(aliases.map(k => [k, norm.normalizeStrategyKey(k)])),
  formatters,
  csvGeometry: csv.FULL_EXPORT_GEOMETRY_COLUMNS,
}));
`;

function loadFe() {
  const raw = execFileSync(
    process.execPath,
    ["--import", "./scripts/register-alias.js", "--input-type=module", "-e", FE_PROBE],
    { cwd: FE_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const line = raw.trim().split("\n").pop();
  return JSON.parse(line);
}

const fe = loadFe();

const { getComponentPoolUpToTier, getAllDryRunComponentPool } = require("../src/config/strategies");
const { TIER_CONFIG } = require("../src/core/risk-engine/tierConfig");
const { STRATEGY_SUPPORTED_TYPES: BE_SUPPORTED } = require("../src/shared/constants/strategySupportedTypes");
const { normalizeStrategyKey } = require("../src/config/strategyKeyNormalizer");
const { filterStrategiesByMode } = require("../src/modules/users/services/entitlement");

const TIERS = ["FOUNDRY", "FORGE", "MINT", "VAULT"];
let checks = 0;

for (const tier of TIERS) {
  // The FE package includes the backtest-only portfolio. The live pool excludes it.
  assert.ok(!filterStrategiesByMode(TIER_CONFIG[tier].strategies, "live").includes("TREND_SURGE"));
  assert.equal(fe.tierComponents[tier].includes("TREND_SURGE"), tier !== "FOUNDRY");
  assert.deepEqual(
    fe.packageStrategies[tier],
    TIER_CONFIG[tier].strategies.filter(k => k !== "BREAKOUT_RETEST"),
    `FE TIER_PACKAGE_STRATEGIES.${tier} drifted from BE live entitlement`,
  );
  checks++;

  // Component race pool unlocked up to this tier. The FE backtest picker
  // intentionally keeps halted BREAKOUT_RETEST in the VAULT package for explicit
  // backtest validation while the BE live/dry-run pool excludes it (BS_BR halt),
  // so VAULT is compared against the full dry-run component pool instead.
  assert.deepEqual(
    fe.tierComponents[tier].filter(k => k !== "TREND_SURGE"),
    tier === "VAULT" ? getAllDryRunComponentPool() : getComponentPoolUpToTier(tier),
    `FE TIER_PACKAGE_COMPONENTS.${tier} drifted from BE component pool`,
  );
  checks++;
}

// Strategy → supported trade types must be identical on both sides.
const allSupportedKeys = new Set([...Object.keys(BE_SUPPORTED), ...Object.keys(fe.supported)]);
for (const key of allSupportedKeys) {
  assert.deepEqual(
    fe.supported[key],
    BE_SUPPORTED[key],
    `STRATEGY_SUPPORTED_TYPES.${key} differs: FE=${JSON.stringify(fe.supported[key])} BE=${JSON.stringify(BE_SUPPORTED[key])}`,
  );
  checks++;
}

// Legacy alias normalization must agree on both sides.
for (const [alias, feNormalized] of Object.entries(fe.aliases)) {
  assert.equal(
    feNormalized,
    normalizeStrategyKey(alias),
    `normalizeStrategyKey("${alias}") differs between FE and BE`,
  );
  checks++;
}

// Reason formatter outputs (entry reasons, exit reasons, exit labels) must match.
const BE_FMT = require("../src/shared/csv/strategyReasonFormatters");
const SAMPLE_META = {
  side: "LONG", rsi: 28, volumeRatio: 1.8, relVol: 1.8, sweep: true, sweepSide: "SSL", sweepStrength: 2.2,
  fvg: true, fvgSizeAtr: 0.8, displacementAtr: 1.4, bos: true, choch: true, htfTrend: "BULLISH", confidence: 82,
  reg: "BALANCE", adx: 18, bbWidth: 0.8, rsiVal: 28, vwapDev: -1.6, zScore: -2.1, squeezeWidth: 0.6,
  breakoutVolume: 1.9, retestDepth: 0.35, rejectionWick: 0.55, consolidationBars: 28,
  spring: { detected: true, depthAtr: 0.4 }, stopVolume: true, effortResult: true, htfAlign: true,
  structure: "HH/HL", vwapReclaim: true, auctionEdge: true, killZone: "LONDON", liquidityRaid: true, oiSpike: true,
};
for (const [key, feReasons] of Object.entries(fe.formatters.entries)) {
  assert.deepEqual(feReasons, BE_FMT.resolveEntryReasons(key, SAMPLE_META), `resolveEntryReasons(${key}) differs FE vs BE`);
  checks++;
}
for (const [k, feExit] of Object.entries(fe.formatters.exits)) {
  assert.equal(feExit, BE_FMT.formatExitReason(k), `formatExitReason(${k}) differs FE vs BE`);
  checks++;
}
assert.deepEqual(fe.formatters.exitLabels, BE_FMT.EXIT_REASON_LABELS, "EXIT_REASON_LABELS differs FE vs BE");
checks++;

// Shared ML geometry columns must have identical keys/labels on both sides.
const { FULL_EXPORT_GEOMETRY_COLUMNS: BE_GEOM } = require("../src/shared/csv/tradeExportCsv");
assert.deepEqual(fe.csvGeometry, BE_GEOM, "FULL_EXPORT_GEOMETRY_COLUMNS differs FE vs BE");
checks++;

console.log(`\n═══ FE ↔ BE strategy parity ═══\n`);
console.log(`  ✓ ${checks} parity checks passed (${TIERS.length} tiers, ${allSupportedKeys.size} strategy type sets, ${Object.keys(fe.aliases).length} aliases)`);
console.log("\nAll FE↔BE parity checks passed.\n");
