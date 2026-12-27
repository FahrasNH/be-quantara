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
  // Live umbrella engines unlocked at this tier (BREAKOUT_RETEST excluded while halted).
  assert.deepEqual(
    fe.packageStrategies[tier],
    filterStrategiesByMode(TIER_CONFIG[tier].strategies, "live"),
    `FE TIER_PACKAGE_STRATEGIES.${tier} drifted from BE live entitlement`,
  );
  checks++;

  // Component race pool unlocked up to this tier. The FE backtest picker
  // intentionally keeps halted BREAKOUT_RETEST in the VAULT package for explicit
  // backtest validation while the BE live/dry-run pool excludes it (BS_BR halt),
  // so VAULT is compared against the full dry-run component pool instead.
  assert.deepEqual(
    fe.tierComponents[tier],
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

console.log(`\n═══ FE ↔ BE strategy parity ═══\n`);
console.log(`  ✓ ${checks} parity checks passed (${TIERS.length} tiers, ${allSupportedKeys.size} strategy type sets, ${Object.keys(fe.aliases).length} aliases)`);
console.log("\nAll FE↔BE parity checks passed.\n");
