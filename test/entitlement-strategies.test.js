/**
 * entitlement strategy-mode helpers — unit tests (TASK 2.1).
 * Menguji bagian PURE (tanpa DB): isStrategyLiveReady + filterStrategiesByMode.
 * Mencakup AC-07 (BR tidak boleh live).
 */
const { isStrategyLiveReady, filterStrategiesByMode } = require("../src/services/entitlement");

let pass = 0, fail = 0;
const t = (name, cond) => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else      { fail++; console.log(`  ❌ ${name}`); }
};

console.log("\n🎫 entitlement strategy-mode Unit Tests\n");

// ── isStrategyLiveReady ─────────────────────────────────────────────────────
t("ADAPTIVE_FUSION live-ready", isStrategyLiveReady("ADAPTIVE_FUSION") === true);
t("TREND_SURGE dry-run only", isStrategyLiveReady("TREND_SURGE") === false);
t("MEAN_REVERSION live-ready", isStrategyLiveReady("MEAN_REVERSION") === true);
t("AC-07: BREAKOUT_STORM NOT live-ready (dry-run only)", isStrategyLiveReady("BREAKOUT_STORM") === false);

// ── filterStrategiesByMode ──────────────────────────────────────────────────
const vault = ["SMART_MONEY_CONCEPTS", "TREND_SURGE", "MEAN_REVERSION", "BREAKOUT_STORM"];

{
  const dry = filterStrategiesByMode(vault, "dry");
  t("dry mode → preserves only supplied tier strategies",
    JSON.stringify(dry) === JSON.stringify(vault));
}
{
  const live = filterStrategiesByMode(vault, "live");
  t("AC-07: live mode → portfolios excluded", live.length === 2);
  t("live mode → BR tidak ada", !live.includes("BREAKOUT_STORM"));
  t("live mode → AF/MR tetap ada",
    live.includes("SMART_MONEY_CONCEPTS") && !live.includes("TREND_SURGE") && live.includes("MEAN_REVERSION"));
}
{
  t("filter mengembalikan salinan (tidak mutasi input)",
    (() => { const src = ["SMART_MONEY_CONCEPTS"]; const out = filterStrategiesByMode(src, "dry"); out.push("X"); return src.length === 1; })());
  t("input non-array → array kosong", filterStrategiesByMode(null, "live").length === 0);
}

console.log(`\n  TESTS: ${pass} passed, ${fail} failed (${pass + fail} total)`);
console.log(fail === 0 ? "  ✅ ALL TESTS PASSED\n" : "  ❌ SOME TESTS FAILED\n");
process.exit(fail === 0 ? 0 : 1);
