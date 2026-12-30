// ─────────────────────────────────────────────
// entitlement.js — Tier Entitlement Service
//
// Single place for all tier-based access checks.
// Import canUseStrategy() wherever strategy access must be verified.
// ─────────────────────────────────────────────

const { canUseStrategy, getTierConfig } = require("../../../core/risk-engine/tierConfig");
const { getActiveSubscription, getUserTier } = require("./userTier");
// Sumber kebenaran strategi yang belum boleh live (single source of truth).
const { DRY_RUN_ONLY_STRATEGIES } = require("../../../shared/middleware/strategyGuard");
const {
  isBsBrHaltedKey,
  getComponentPoolUpToTier,
  getAllDryRunComponentPool,
} = require("../../../config/strategies");
const { isTrendPortfolio, isRetiredTrendKey } = require("../../../config/strategyKeyNormalizer");
const { DRY_RUN_COMPONENT_STRATEGIES } = require("../../../config/dryRunNewsStrategy");

/**
 * Dry-run defaults to the complete eligible observation pool. Set this
 * explicitly to false only when a tier-limited dry-run is needed for testing.
 */
const DRY_RUN_ALL_STRATEGIES = process.env.DRY_RUN_ALL_STRATEGIES !== "false";

/**
 * Apakah strategi sudah siap untuk LIVE trading (bukan dry-run-only)?
 * Pure function — mengacu ke DRY_RUN_ONLY_STRATEGIES (mis. BREAKOUT_RETEST).
 * @param {string} strategyKey
 * @returns {boolean}
 */
function isStrategyLiveReady(strategyKey) {
  if (isBsBrHaltedKey(strategyKey) || isTrendPortfolio(strategyKey) || isRetiredTrendKey(strategyKey)) return false;
  return !DRY_RUN_ONLY_STRATEGIES.has(strategyKey)
    && !DRY_RUN_ONLY_STRATEGIES.has(String(strategyKey || "").toUpperCase());
}

/**
 * Saring daftar strategi sesuai mode eksekusi.
 * Pure function (mudah di-test) — dipisah dari getTierStrategies yang menyentuh DB.
 * @param {string[]} strategies
 * @param {("dry"|"live")} mode
 * @returns {string[]}
 */
function filterStrategiesByMode(strategies, mode) {
  const list = Array.isArray(strategies) ? strategies : [];
  if (mode === "live") {
    return list.filter((s) => !isBsBrHaltedKey(s)).filter(isStrategyLiveReady);
  }
  // Dry-run is the technical observation mode. Always return the complete
  // component pool by default, including halted BREAKOUT_RETEST for paper-only
  // validation. A caller can opt into the old tier-limited pool explicitly via
  // DRY_RUN_ALL_STRATEGIES=false.
  return DRY_RUN_ALL_STRATEGIES
    ? DRY_RUN_COMPONENT_STRATEGIES.slice()
    : list.filter(key => !isTrendPortfolio(key) && !isRetiredTrendKey(key));
}

/**
 * Resolve which strategy keys to spawn for auto multi-strategy execution.
 * Live: umbrella keys from tierConfig (1–4). Dry-run: the eligible component
 * strategies used for staging observation (or a tier-limited pool when
 * DRY_RUN_ALL_STRATEGIES=false).
 *
 * @param {string} tier
 * @param {("dry"|"live")} mode
 * @returns {string[]}
 */
function resolveExecutionStrategies(tier, mode) {
  if (mode === "live") {
    return (getTierConfig(tier)?.strategies ?? []).filter(key => !isTrendPortfolio(key));
  }
  return DRY_RUN_ALL_STRATEGIES
    ? getAllDryRunComponentPool()
    : getComponentPoolUpToTier(tier);
}

/**
 * Assert that a user's tier allows a given strategy.
 * Throws an object with { status, body } if denied — catch and send as response.
 *
 * @param {string} userId
 * @param {string} strategyKey
 * @throws {{ status: number, body: object }}
 */
async function assertStrategyAllowed(userId, strategyKey) {
  if (strategyKey === "GROK_AI_TRADING") {
    const GrokTradingService = require("../../research/services/GrokTradingService");
    const access = await GrokTradingService.canUseGrokTrading(userId);
    if (!access.allowed) {
      throw {
        status: 403,
        body: {
          ok: false,
          statusCode: 403,
          message: access.reason || "Grok Live Trading tidak tersedia untuk tier kamu.",
          tier: access.tier ?? null,
          requiredTier: "VAULT",
        },
      };
    }
    return getUserTier(userId);
  }

  const tier = await getUserTier(userId);
  const result = canUseStrategy(tier, strategyKey);

  if (!result.allowed) {
    const err = {
      status: 403,
      body: {
        ok: false,
        statusCode: 403,
        message: result.requiredTier
          ? `Strategy "${strategyKey}" membutuhkan tier ${result.requiredTier}. Tier kamu sekarang: ${tier}.`
          : `Strategy "${strategyKey}" tidak tersedia.`,
        currentTier:  tier,
        requiredTier: result.requiredTier ?? null,
      },
    };
    throw err;
  }

  return tier;
}

/**
 * Return all strategies for a user's tier, plus locked list (with required tier).
 * Used by /strategies/available endpoint.
 *
 * @param {string} userId
 * @returns {Promise<{ tier: string, allowed: string[], locked: Array<{key, requiredTier}> }>}
 */
async function getStrategyEntitlements(userId) {
  const { TIER_ORDER, TIER_CONFIG } = require("../../../core/risk-engine/tierConfig");
  const tier = await getUserTier(userId);
  const config = getTierConfig(tier);

  const allowed = config?.strategies ?? [];

  // Collect all strategies from higher tiers that are locked
  const locked = [];
  for (const t of TIER_ORDER) {
    for (const s of TIER_CONFIG[t].strategies) {
      if (!allowed.includes(s) && !locked.find((l) => l.key === s)) {
        locked.push({ key: s, requiredTier: t });
      }
    }
  }

  // Grok AI Trading — tier gate terpisah (VAULT / open mode)
  const grokExtras = [];
  try {
    const GrokTradingService = require("../../research/services/GrokTradingService");
    const access = await GrokTradingService.canUseGrokTrading(userId);
    if (access.allowed) grokExtras.push("GROK_AI_TRADING");
    else if (!locked.find(l => l.key === "GROK_AI_TRADING")) {
      locked.push({ key: "GROK_AI_TRADING", requiredTier: "VAULT" });
    }
  } catch { /* ignore */ }

  const allowedWithGrok = [...allowed, ...grokExtras.filter(k => !allowed.includes(k))];

  return { tier, allowed: allowedWithGrok, locked };
}

/**
 * Grok Confirm Gate otomatis untuk live bot bila server siap + user berhak (Vault / open mode).
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
async function shouldAutoEnableGrokConfirm(userId) {
  try {
    const GrokConfirmService = require("../../research/services/GrokConfirmService");
    if (!GrokConfirmService.isEnabled()) return false;
    const access = await GrokConfirmService.canUseGrokConfirm(userId, { backtest: false });
    return access.allowed === true;
  } catch {
    return false;
  }
}

/**
 * Status Grok Confirm untuk UI bot (auto-include Vault, ketersediaan server).
 * @param {string} userId
 */
async function getGrokConfirmEntitlement(userId) {
  try {
    const GrokConfirmService = require("../../research/services/GrokConfirmService");
    const available = GrokConfirmService.isEnabled();
    const included = available ? await shouldAutoEnableGrokConfirm(userId) : false;
    return { grokConfirmAvailable: available, grokConfirmIncluded: included };
  } catch {
    return { grokConfirmAvailable: false, grokConfirmIncluded: false };
  }
}

/**
 * Daftar strategi yang HARUS dijalankan otomatis untuk user (dari tier-nya).
 * Inti fitur "Auto Multi-Strategy Execution per Coin": user tidak memilih strategi;
 * semua strategi tier dijalankan serentak. Dalam mode "live", strategi yang masih
 * dry-run-only (mis. BREAKOUT_RETEST) di-exclude agar tidak live trade (AC-07).
 *
 * @param {string} userId
 * @param {("dry"|"live")} [mode="dry"]
 * @returns {Promise<string[]>}
 */
async function getTierStrategies(userId, mode = "dry") {
  const tier = await getUserTier(userId);
  const raw = resolveExecutionStrategies(tier, mode);
  return filterStrategiesByMode(raw, mode);
}

module.exports = {
  getUserTier,
  getActiveSubscription,
  assertStrategyAllowed,
  getStrategyEntitlements,
  getTierStrategies,
  resolveExecutionStrategies,
  isStrategyLiveReady,
  filterStrategiesByMode,
  shouldAutoEnableGrokConfirm,
  getGrokConfirmEntitlement,
  DRY_RUN_ALL_STRATEGIES,
};
