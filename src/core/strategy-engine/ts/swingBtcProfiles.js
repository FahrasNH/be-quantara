/**
 * swingBtcProfiles.js — opt-in Swing Trend Following BTC research profile catalog.
 *
 * Profiles are RESEARCH_ONLY and disabled by default. Activation requires:
 *   - an explicit profileId opt-in (backtest opts/config or BotEngine config),
 *   - the BTC_SWING_PROFILE_ENABLED=true feature flag, and
 *   - eligibility (TREND_FOLLOWING, Swing leg only, BTCUSD/BTCUSDT canonical).
 *
 * Without an explicit profileId (or with the flag off) every existing code path
 * keeps its legacy behaviour unchanged. The planner itself is pure and
 * deterministic; this module only owns the catalog, symbol canonicalisation,
 * feature flag resolution and small config/replay manifest helpers.
 */

"use strict";

const crypto = require("crypto");
const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");
const { normalizeSymbol } = require("../../../shared/constants/allowedSymbols");

const SWING_BTC_PROFILE_FLAG_ENV = "BTC_SWING_PROFILE_ENABLED";

const SWING_BTC_SYMBOL_ALLOW_LIST = Object.freeze(["BTCUSD", "BTCUSDT"]);

/**
 * Shared eligibility / execution rules for the research Swing BTC profiles.
 * Values follow docs/SWING_TREND_FOLLOWING_BTC_IMPLEMENTATION.md.
 */
const SHARED_PROFILE_RULES = Object.freeze({
  strategyKey: "TREND_FOLLOWING",
  tradeType: "Swing",
  symbolAllowList: SWING_BTC_SYMBOL_ALLOW_LIST,
  entryTimeframe: "4h",
  middleTimeframe: "4h",
  trendTimeframe: "1w",
  entryMode: "close", // direct entry at signal close; no new retest model
  exitMode: "full_sl_tp", // replay parity: full TP or full SL at initial levels
  baseRiskFraction: 0.0035,
  transitionMultiplier: 0.75,
  transitionMultiplierMode: "once",
  regimeRequired: "TRANSITION",
  regimeMinStrength: 0.5,
  regimeMaxStrengthExclusive: 0.8,
  weeklyEmaFast: 9,
  weeklyEmaMid: 21,
  weeklyEmaSlow: 50,
  weeklyAdxPeriod: 14,
  weeklyAdxMin: 25,
  weeklyMinWarmupBars: 50,
  donchianPeriod: 20,
  minVolRatio: 1.0,
  atrMinPct: 0.8,
  requireFreshBreakout: true,
  // Audit config used minEdgeFeeMultiple: 0; the planner still exposes a real
  // fee-edge gate and a conservative default multiple of 1x round-trip cost.
  minEdgeFeeMultiple: 1,
  feeRateDefault: 0,
  slippageDefault: 0,
});

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const SWING_BTC_PROFILES = deepFreeze({
  BTC_SWING_TP5_TRANSITION_V1: {
    ...SHARED_PROFILE_RULES,
    profileId: "BTC_SWING_TP5_TRANSITION_V1",
    profileVersion: 1,
    status: "RESEARCH_ONLY",
    enabled: false,
    atrStopMultiple: 2.5,
    minStopPct: 0.01,
    maxStopPct: 0.05,
    takeProfitPct: 0.05,
  },
  BTC_SWING_TP8_ATR1_REFERENCE: {
    ...SHARED_PROFILE_RULES,
    profileId: "BTC_SWING_TP8_ATR1_REFERENCE",
    profileVersion: 1,
    status: "RESEARCH_ONLY",
    enabled: false,
    atrStopMultiple: 1.0,
    minStopPct: 0,
    maxStopPct: null,
    takeProfitPct: 0.08,
  },
  BTC_SWING_TP8_TRANSITION_V1: {
    ...SHARED_PROFILE_RULES,
    profileId: "BTC_SWING_TP8_TRANSITION_V1",
    profileVersion: 1,
    status: "RESEARCH_ONLY",
    enabled: false,
    backtestOnly: true,
    atrStopMultiple: 2.5,
    minStopPct: 0.01,
    maxStopPct: 0.05,
    takeProfitPct: 0.08,
  },
});

const SWING_BTC_PROFILE_IDS = Object.freeze(Object.keys(SWING_BTC_PROFILES));

function getSwingBtcProfile(profileId) {
  if (typeof profileId !== "string") return null;
  const id = profileId.trim();
  if (!id) return null;
  return SWING_BTC_PROFILES[id] || null;
}

const resolveSwingBtcProfile = getSwingBtcProfile;

function listSwingBtcProfiles() {
  return SWING_BTC_PROFILE_IDS.map((id) => SWING_BTC_PROFILES[id]);
}

/** Feature flag is fail-closed: only the literal string "true" enables it. */
function isSwingBtcProfileFeatureEnabled(env = process.env) {
  const raw = env?.[SWING_BTC_PROFILE_FLAG_ENV];
  return String(raw ?? "").trim().toLowerCase() === "true";
}

/**
 * Canonicalise a backend/UI symbol to the profile allowlist vocabulary.
 * "BTC/USDT:USDT", "BTC/USDT", "btcusdt" → "BTCUSDT"; "BTC/USD" → "BTCUSD".
 */
function canonicalizeSwingBtcSymbol(symbol) {
  const raw = String(symbol || "").toUpperCase().trim();
  if (!raw) return "";
  const withoutSettle = raw.split(":")[0].trim();
  const compact = withoutSettle.replace(/[\s/_-]+/g, "");
  if (compact === "BTCUSD" || compact === "XBTUSD") return "BTCUSD";
  if (compact === "BTCUSDT" || compact === "XBTUSDT") return "BTCUSDT";
  // Fall back to the platform normaliser for other forms (e.g. BTCUSDT.P is
  // not an allowed profile symbol; keep the raw compact form so it is rejected).
  if (compact.endsWith("USDT") && withoutSettle.includes("/")) {
    return normalizeSymbol(withoutSettle.split("/")[0]);
  }
  return compact;
}

function normalizeSwingBtcTradeType(value) {
  const raw = String(value ?? "").trim().toUpperCase();
  if (!raw) return null;
  if (raw === "SWING" || raw === "C" || raw === "SWING_TRADING") return "Swing";
  if (raw === "INTRADAY" || raw === "B" || raw === "DAY_TRADING") return "Intraday";
  if (raw === "SCALPING" || raw === "A" || raw === "AGGRESSIVE_SCALPING") return "Scalping";
  return String(value).trim();
}

/**
 * Resolve whether a profile can be activated for a run / live config.
 * `featureEnabled: false` means the request must be ignored completely so the
 * legacy path remains byte-identical (not an error).
 */
function resolveSwingBtcProfileActivation({
  profileId,
  strategyKey = null,
  tradeType = null,
  symbol = null,
  activeTypes = null,
  env = process.env,
} = {}) {
  const requestedId = typeof profileId === "string" ? profileId.trim() : "";
  const featureEnabled = isSwingBtcProfileFeatureEnabled(env);
  if (!requestedId) {
    return { requested: false, active: false, featureEnabled, reasonCode: null };
  }
  if (!featureEnabled) {
    return {
      requested: true,
      active: false,
      featureEnabled: false,
      profileId: requestedId,
      reasonCode: "PROFILE_DISABLED",
    };
  }

  const profile = getSwingBtcProfile(requestedId);
  if (!profile) {
    return {
      requested: true,
      active: false,
      featureEnabled: true,
      profileId: requestedId,
      reasonCode: "PROFILE_DISABLED",
    };
  }

  const canonicalSymbol = canonicalizeSwingBtcSymbol(symbol);
  if (!profile.symbolAllowList.includes(canonicalSymbol)) {
    return {
      requested: true,
      active: false,
      featureEnabled: true,
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      canonicalSymbol,
      reasonCode: "PROFILE_SYMBOL_UNSUPPORTED",
    };
  }

  if (strategyKey != null) {
    const canonicalStrategy = normalizeStrategyKey(String(strategyKey).trim().toUpperCase());
    if (canonicalStrategy !== profile.strategyKey) {
      return {
        requested: true,
        active: false,
        featureEnabled: true,
        profileId: profile.profileId,
        profileVersion: profile.profileVersion,
        canonicalSymbol,
        reasonCode: "PROFILE_TRADE_TYPE_CONFLICT",
      };
    }
  }

  const normalizedTradeType = tradeType != null ? normalizeSwingBtcTradeType(tradeType) : null;
  const normalizedTypes = Array.isArray(activeTypes) && activeTypes.length
    ? activeTypes.map(normalizeSwingBtcTradeType)
    : null;

  if (tradeType != null && normalizedTradeType !== profile.tradeType) {
    return {
      requested: true,
      active: false,
      featureEnabled: true,
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      canonicalSymbol,
      reasonCode: "PROFILE_TRADE_TYPE_CONFLICT",
    };
  }
  if (normalizedTypes) {
    if (normalizedTypes.length !== 1 || normalizedTypes[0] !== profile.tradeType) {
      return {
        requested: true,
        active: false,
        featureEnabled: true,
        profileId: profile.profileId,
        profileVersion: profile.profileVersion,
        canonicalSymbol,
        reasonCode: "PROFILE_TRADE_TYPE_CONFLICT",
      };
    }
  } else if (normalizedTradeType == null) {
    return {
      requested: true,
      active: false,
      featureEnabled: true,
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      canonicalSymbol,
      reasonCode: "PROFILE_TRADE_TYPE_CONFLICT",
    };
  }

  return {
    requested: true,
    active: true,
    featureEnabled: true,
    profile,
    profileId: profile.profileId,
    profileVersion: profile.profileVersion,
    canonicalSymbol,
    reasonCode: null,
  };
}

function finitePositive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Compute base/transition/effective risk fractions exactly once.
 * `baseRiskFraction` is the absolute Swing base override when provided (e.g.
 * typeOverrides.Swing.riskPerTrade=0.0035), else the profile base (0.0035).
 * The transition multiplier (0.75) is applied once here; callers must pass the
 * returned effectiveRiskFraction to sizing without scaling it again.
 */
function computeSwingBtcEffectiveRiskFraction(profileOrId, options = {}) {
  const profile = typeof profileOrId === "string"
    ? getSwingBtcProfile(profileOrId)
    : profileOrId;
  if (!profile || typeof profile !== "object") return null;
  const baseRiskFraction = finitePositive(options.baseRiskFraction) ?? profile.baseRiskFraction;
  const transitionMultiplier = finitePositive(options.transitionMultiplier) ?? profile.transitionMultiplier;
  if (!baseRiskFraction || !transitionMultiplier) return null;
  return {
    baseRiskFraction,
    transitionMultiplier,
    multiplierApplied: true,
    multiplierMode: profile.transitionMultiplierMode || "once",
    effectiveRiskFraction: baseRiskFraction * transitionMultiplier,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

/** Deterministic SHA-256 hash of a profile/research configuration snapshot. */
function computeSwingBtcConfigHash(value) {
  const payload = typeof value === "string" ? value : stableStringify(value);
  return crypto.createHash("sha256").update(payload).digest("hex");
}

/**
 * Stage 0 replay manifest helper (lightweight): lock profile parameters,
 * config hash, symbol/type, flags, cost model and candle-input hash.
 */
function buildSwingBtcReplayManifest({
  profileId = "BTC_SWING_TP5_TRANSITION_V1",
  backendVersion = null,
  candlesHash = null,
  startTime = null,
  endTime = null,
  exchange = null,
  feeSource = null,
  symbol = null,
  tradeType = "Swing",
  featureFlags = {},
  config = {},
  exitMode = null,
  managementMode = null,
} = {}) {
  const profile = getSwingBtcProfile(profileId);
  const canonicalSymbol = canonicalizeSwingBtcSymbol(symbol);
  const manifestConfig = {
    profileId,
    profileVersion: profile?.profileVersion ?? null,
    symbol: canonicalSymbol || symbol,
    tradeType: normalizeSwingBtcTradeType(tradeType) ?? tradeType,
    featureFlags: { BTC_SWING_PROFILE_ENABLED: false, ...featureFlags },
    config,
    exitMode: exitMode ?? profile?.exitMode ?? null,
    managementMode: managementMode ?? profile?.exitMode ?? null,
  };
  return {
    manifestVersion: 1,
    profileId,
    profileVersion: profile?.profileVersion ?? null,
    profileStatus: profile?.status ?? null,
    profileParams: profile ? { ...profile } : null,
    backendVersion,
    candlesHash,
    startTime,
    endTime,
    exchange,
    feeSource,
    symbol: canonicalSymbol || symbol,
    tradeType: manifestConfig.tradeType,
    featureFlags: manifestConfig.featureFlags,
    config,
    exitMode: manifestConfig.exitMode,
    managementMode: manifestConfig.managementMode,
    configHash: computeSwingBtcConfigHash(manifestConfig),
  };
}

module.exports = {
  SWING_BTC_PROFILE_FLAG_ENV,
  SWING_BTC_SYMBOL_ALLOW_LIST,
  SWING_BTC_PROFILES,
  SWING_BTC_PROFILE_CATALOG: SWING_BTC_PROFILES,
  PROFILE_CATALOG: SWING_BTC_PROFILES,
  SWING_BTC_PROFILE_IDS,
  getSwingBtcProfile,
  resolveSwingBtcProfile,
  listSwingBtcProfiles,
  isSwingBtcProfileFeatureEnabled,
  canonicalizeSwingBtcSymbol,
  normalizeSwingBtcTradeType,
  resolveSwingBtcProfileActivation,
  computeSwingBtcEffectiveRiskFraction,
  computeSwingBtcConfigHash,
  buildSwingBtcReplayManifest,
  stableStringify,
};
