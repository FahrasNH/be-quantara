const {
  STRATEGY_RECAP_CATALOG,
  LIVE_RECAP_KEYS,
} = require("./strategyRecapCatalog");
const {
  STRATEGY_MIGRATION_MAP,
  STRATEGY_ABBREV,
  normalizeStrategyKey,
  isRetiredStrategy,
  ingressNormalizeStrategyKey,
  isLegacyAlias,
  isGen1StrategyKey,
  normalizeTradeTypeKey,
  LEGACY_TRADE_TYPE_ALIASES,
  GEN1_STRATEGY_LITERALS,
  abbrevToEngine,
  ABBREV_TO_ENGINE,
  getGen1DeprecationStats,
  resetGen1DeprecationStats,
} = require("./strategyKeyNormalizer");

// AF and MD run independent components. TS and BS are fixed BTC portfolios.

// ─── Umbrella identifiers ────────────────────────────────────────────────────

const UMBRELLA_STRATEGIES = {
  ADAPTIVE_FUSION: "AF",
  TREND_SURGE:     "TS",
  MEAN_DRIFT:      "MD",
  BREAKOUT_STORM:  "BS",
};

// ─── Active component strategy keys ──────────────────────────────────────────

const COMPONENT_STRATEGIES = {
  // ADAPTIVE_FUSION — FOUNDRY Tier (3 independent racers: SMC + Wyckoff + VSA)
  SMART_MONEY_CONCEPTS:     "SMART_MONEY_CONCEPTS",     // Smart Money Concepts     ✅ LIVE (racer)
  WYCKOFF: "WYCKOFF", // Wyckoff Spring/Upthrust  ✅ LIVE (racer)
  VOLUME_SPREAD_ANALYSIS:     "VOLUME_SPREAD_ANALYSIS",     // Volume Spread Analysis   ✅ LIVE (racer)
  AF_LS:      "AF_LS",      // Liquidity Sweep          ⏳ Sprint 9+
  AF_OBR:     "AF_OBR",     // Order Block Retest       ⏳ Sprint 9+

  TREND_SURGE: "TREND_SURGE",

  // MEAN_DRIFT — MINT Tier (Sprint 10: race-to-confirm)
  //   ADX Trend Strength Filter remains overlay inside MEAN_REVERSION (not a racer)
  MEAN_REVERSION:  "MEAN_REVERSION",    // Mean Reversion           ✅ LIVE (racer)
  SUPPLY_AND_DEMAND:  "SUPPLY_AND_DEMAND",    // Supply and Demand        ✅ LIVE (racer — Sprint 10)
  STATISTICAL_ARBITRAGE:  "STATISTICAL_ARBITRAGE",    // Statistical Arbitrage    ✅ LIVE (racer — Sprint 10)

  BREAKOUT_STORM: "BREAKOUT_STORM",
};

/**
 * Experimental / bonus keys — registered in StrategyRegistry but NOT part of
 * umbrella race pools or TIER_COMPONENT_MAP.active.
 */
const EXPERIMENTAL_STRATEGIES = {
  GROK_AI_TRADING: "GROK_AI_TRADING", // VAULT bonus; LLM entry engine — use sparingly
  GROK_NEWS_TRADING: "GROK_NEWS_TRADING", // dry-run-only macro-news experiment
};

// Gen1→Gen2 mapping lives in strategyKeyNormalizer.js (ACL SSOT).

// ─── Tier → component mapping ─────────────────────────────────────────────────

const TIER_COMPONENT_MAP = {
  FOUNDRY: {
    active: ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"],
    umbrella: "ADAPTIVE_FUSION",
    abbrev: "AF",
    // Sprint 12: umbrella is a tier access bag; components race independently.
    combination: { mode: "race", participants: ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"] },
  },
  FORGE: {
    active: ["TREND_SURGE"],
    umbrella: "TREND_SURGE",
    abbrev: "TS",
    combination: { mode: "single", participants: ["TREND_SURGE"] },
  },
  MINT: {
    active: ["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"],
    umbrella: "MEAN_DRIFT",
    abbrev: "MD",
    combination: { mode: "race", participants: ["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"] },
  },
  VAULT: {
    active: ["BREAKOUT_STORM"],
    umbrella: "BREAKOUT_STORM",
    abbrev: "BS",
    combination: { mode: "single", participants: ["BREAKOUT_STORM"] },
  },
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

const { TIER_ORDER } = require("../core/risk-engine/tierConfig");

/**
 * Get active component keys for a given tier.
 */
function getActiveComponentsForTier(tier) {
  return TIER_COMPONENT_MAP[tier]?.active || [];
}

/**
 * Accumulate race-pool component keys from FOUNDRY through the given tier
 * (inclusive). Used for dry-run multi-strategy execution — tier entitlement
 * unlocks component racers, not just umbrella engine keys.
 * @param {string} tier
 * @returns {string[]}
 */
function getComponentPoolUpToTier(tier) {
  const idx = TIER_ORDER.indexOf(tier);
  const endIdx = idx >= 0 ? idx : 0;
  const pool = [];
  const seen = new Set();
  for (let i = 0; i <= endIdx; i++) {
    for (const key of TIER_COMPONENT_MAP[TIER_ORDER[i]]?.active || []) {
      if (!seen.has(key)) {
        seen.add(key);
        pool.push(key);
      }
    }
  }
  return pool;
}

function getAllDryRunComponentPool() {
  return LIVE_COMPONENT_KEYS.slice();
}

function isActiveComponent(key) {
  return LIVE_COMPONENT_KEYS.includes(key) || key === "GROK_AI_TRADING";
}

/** Display metadata for live engines + race components (UI / filter catalog). */
const STRATEGY_CATALOG_BASE = {
  SMART_MONEY_CONCEPTS:     { label: "Smart Money Concepts",     umbrella: "Adaptive Fusion", umbrellaAbbrev: "AF", role: "engine",    status: "production", tier: "FOUNDRY" },
  WYCKOFF: { label: "Wyckoff Method",           umbrella: "Adaptive Fusion", umbrellaAbbrev: "AF", role: "component", status: "production", tier: "FOUNDRY" },
  VOLUME_SPREAD_ANALYSIS:     { label: "Volume Spread Analysis",   umbrella: "Adaptive Fusion", umbrellaAbbrev: "AF", role: "component", status: "production", tier: "FOUNDRY" },
  TREND_SURGE: { label: "Trend Surge", umbrella: "Trend Surge", umbrellaAbbrev: "TS", role: "engine", status: "dry-run-only", tier: "FORGE" },
  MEAN_REVERSION:      { label: "Mean Reversion",              umbrella: "Mean Drift",      umbrellaAbbrev: "MD", role: "engine",    status: "production", tier: "MINT" },
  SUPPLY_AND_DEMAND:      { label: "Supply and Demand",           umbrella: "Mean Drift",      umbrellaAbbrev: "MD", role: "component", status: "production", tier: "MINT" },
  STATISTICAL_ARBITRAGE:      { label: "Statistical Arbitrage",       umbrella: "Mean Drift",      umbrellaAbbrev: "MD", role: "component", status: "production", tier: "MINT" },
  BREAKOUT_STORM: { label: "Breakout Storm", umbrella: "Breakout Storm", umbrellaAbbrev: "BS", role: "engine", status: "dry-run-only", tier: "VAULT" },
};

/** Merge Trading Strategy Recap.pdf Konsep/Indicator/trade-type SSOT into catalog rows. */
const STRATEGY_CATALOG = Object.fromEntries(
  LIVE_RECAP_KEYS.map((key) => {
    const base = STRATEGY_CATALOG_BASE[key];
    const recap = STRATEGY_RECAP_CATALOG[key] || {};
    return [key, {
      ...base,
      pdfName: recap.pdfName || base.label,
      concept: recap.concept || null,
      indicators: recap.indicators || null,
      pdfTradeType: recap.pdfTradeType || null,
      runtimeTradeTypes: recap.runtimeTradeTypes || null,
      recapStatus: recap.recapStatus || null,
      recapNotes: recap.recapNotes || null,
      description: recap.concept || base.label,
    }];
  })
);

const EXPERIMENTAL_STRATEGY_CATALOG = Object.freeze([
  {
    key: "GROK_AI_TRADING",
    label: "Grok AI Trading",
    description: "Experimental Grok entry engine; not part of the automatic tier race.",
    status: "experimental",
    tier: "VAULT",
    abbrev: STRATEGY_ABBREV.GROK_AI_TRADING,
  },
  {
    key: "GROK_NEWS_TRADING",
    label: "Grok News Trading (dry-run only)",
    description: "Paper-only Tier A/B news reaction strategy; Tier C commentary is excluded.",
    status: "dry-run-only",
    tier: null,
    abbrev: STRATEGY_ABBREV.GROK_NEWS_TRADING,
  },
]);

const CANONICAL_ENGINE_KEYS = ["SMART_MONEY_CONCEPTS", "TREND_SURGE", "MEAN_REVERSION", "BREAKOUT_STORM"];
const LIVE_COMPONENT_KEYS = [...LIVE_RECAP_KEYS];

/**
 * Single catalog for strategy pickers / filters.
 * Legacy Gen1 aliases are intentionally omitted from `engines`/`components`
 * (normalize via STRATEGY_MIGRATION_MAP). Overlay modifiers (ADX / OI+Funding)
 * are never listed — they are not selectable strategies.
 */
function getStrategyCatalog() {
  const engines = CANONICAL_ENGINE_KEYS.map((key) => ({
    key,
    ...STRATEGY_CATALOG[key],
    abbrev: STRATEGY_ABBREV[key],
  }));
  const components = LIVE_COMPONENT_KEYS.map((key) => ({
    key,
    ...STRATEGY_CATALOG[key],
    abbrev: STRATEGY_ABBREV[key],
  }));
  const umbrellas = Object.entries(TIER_COMPONENT_MAP).map(([tier, cfg]) => ({
    tier,
    key: CANONICAL_ENGINE_KEYS.find((k) => STRATEGY_CATALOG[k]?.tier === tier) || cfg.active[0],
    label: STRATEGY_CATALOG[cfg.active[0]]?.umbrella || cfg.umbrella,
    abbrev: cfg.abbrev,
    components: cfg.active,
  }));
  return {
    engines,
    components,
    experimental: EXPERIMENTAL_STRATEGY_CATALOG,
    umbrellas,
    aliases: Object.fromEntries(
      Object.entries(STRATEGY_MIGRATION_MAP).filter(([, key]) => !isRetiredStrategy(key))
    ),
  };
}

/** Umbrella key → live race participant component keys (for RAG vector fan-out). */
const UMBRELLA_RAG_COMPONENTS = Object.freeze(
  Object.fromEntries(
    Object.values(TIER_COMPONENT_MAP).map((cfg) => [
      cfg.umbrella,
      (cfg.combination?.participants || cfg.active).map((k) => normalizeStrategyKey(k)),
    ])
  )
);

/**
 * True when key is an umbrella identifier (before normalizeStrategyKey collapses it).
 * @param {string|null|undefined} key
 */
function isUmbrellaStrategyKey(key) {
  const upper = String(key || "").toUpperCase();
  return upper in UMBRELLA_STRATEGIES || upper in UMBRELLA_RAG_COMPONENTS;
}

/**
 * Resolve strategy key(s) for RAG pgvector filters.
 * Umbrella keys fan out to all race participants; component keys return a singleton.
 * @param {string|null|undefined} key
 * @returns {string[]}
 */
function resolveRagStrategyFilterKeys(key) {
  const upper = String(key || "").toUpperCase();
  if (!upper) return [];

  const umbrellaParts = UMBRELLA_RAG_COMPONENTS[upper];
  if (umbrellaParts?.length) return [...umbrellaParts];

  const normalized = normalizeStrategyKey(upper);
  if (normalized && normalized !== upper && isUmbrellaStrategyKey(normalized)) {
    const fromNorm = UMBRELLA_RAG_COMPONENTS[normalized];
    if (fromNorm?.length) return [...fromNorm];
  }

  return normalized ? [normalized] : [];
}

module.exports = {
  UMBRELLA_STRATEGIES,
  COMPONENT_STRATEGIES,
  EXPERIMENTAL_STRATEGIES,
  STRATEGY_MIGRATION_MAP,
  STRATEGY_ABBREV,
  TIER_COMPONENT_MAP,
  STRATEGY_CATALOG,
  EXPERIMENTAL_STRATEGY_CATALOG,
  STRATEGY_RECAP_CATALOG,
  LIVE_RECAP_KEYS,
  CANONICAL_ENGINE_KEYS,
  LIVE_COMPONENT_KEYS,
  GEN1_STRATEGY_LITERALS,
  LEGACY_TRADE_TYPE_ALIASES,
  ABBREV_TO_ENGINE,
  normalizeStrategyKey,
  ingressNormalizeStrategyKey,
  normalizeTradeTypeKey,
  isGen1StrategyKey,
  abbrevToEngine,
  getGen1DeprecationStats,
  resetGen1DeprecationStats,
  getActiveComponentsForTier,
  getComponentPoolUpToTier,
  getAllDryRunComponentPool,
  isActiveComponent,
  isLegacyAlias,
  getStrategyCatalog,
  UMBRELLA_RAG_COMPONENTS,
  isUmbrellaStrategyKey,
  resolveRagStrategyFilterKeys,
};
