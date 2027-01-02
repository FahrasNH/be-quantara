// ─────────────────────────────────────────────
// strategyDefaults.js — strategy engine presets (STRATEGIES SSOT)
//
// Per-strategy leg tuning lives in typeOverrides (Scalping / Intraday / Swing).
// TIME_STOP OFF by default (no maxHoldHours) — opt-in via typeOverrides if needed.
// Deprecated PDF preset keys (AGGRESSIVE_SCALPING / DAY_TRADING / SWING_TRADING)
// and legacy A/B/C resolve via strategyKeyNormalizer ACL at ingress.
//
// Active Foundry runtime uses the fixed AF_BOS_DISPLACEMENT portfolio profile.
// Gen1 strategy keys resolve via strategyKeyNormalizer at getStrategy() ingress.
// ─────────────────────────────────────────────

const {
  ingressNormalizeStrategyKey, isRetiredStrategy,
} = require("./strategyKeyNormalizer");
const { getHtfMode } = require("./htfMode");

/**
 * Per-leg ATR gate — absolute floors + Scalping adaptive (atrGateRelative).
 * Relative gate compares ATR to the leg's own rolling baseline so calm 5m
 * markets (ATR% ~0.05–0.12) are not blanket-rejected by a 0.15% absolute floor.
 *
 */
const DEFAULT_LEG_TYPE_OVERRIDES = Object.freeze({
  Scalping: { atrMinMult: 0.15, atrGateRelative: true, atrRelMin: 0.4, atrRelMax: 4.0 },
  Intraday: { atrMinMult: 0.4 },
  Swing:    { atrMinMult: 0.8 },
});

/**
 * Shared Scalping geometry (Sprint 16 — all 4 umbrellas).
 * Planned RR 2.0 (SL 1.5×ATR / TP 3.0×ATR). TIME_STOP OFF (no maxHoldHours).
 * Backtest + live read typeOverrides.Scalping via calculateRiskConfig slAtrMult/tpAtrMult chain.
 */
const SCALP_GEOMETRY = Object.freeze({
  slAtrMult: 1.5,
  tpAtrMult: 3.0,
});

/** Intraday hold knobs — TIME_STOP OFF (empty; re-enable with maxHoldHours). */
const INTRADAY_HOLD = Object.freeze({});

/** Swing hold knobs — TIME_STOP OFF (empty; re-enable with maxHoldHours). */
const SWING_HOLD = Object.freeze({});

/** Default geometry for Mean Drift components. */
const STANDARD_LEG_TYPE_OVERRIDES = Object.freeze({
  ...DEFAULT_LEG_TYPE_OVERRIDES,
  Scalping: {
    ...DEFAULT_LEG_TYPE_OVERRIDES.Scalping,
    ...SCALP_GEOMETRY,
    // Session filter OFF + TIME_STOP OFF globally
  },
  Intraday: { ...DEFAULT_LEG_TYPE_OVERRIDES.Intraday, ...INTRADAY_HOLD },
  Swing:    { ...DEFAULT_LEG_TYPE_OVERRIDES.Swing, ...SWING_HOLD },
});

/** Shared MD component geometry (no BB/ADX/MR-specific knobs). */
const MD_COMPONENT_BASE = {
  emaFast:       9,
  emaSlow:       21,
  emaTrend:      50,

  rsiPeriod:     14,
  rsiOverbought: 75,
  rsiOversold:   25,
  rsiLongMin:    15,
  rsiLongMax:    25,
  rsiShortMin:   75,
  rsiShortMax:   85,

  atrPeriod:     14,
  atrMultiplier: 1.5,
  riskReward:    2.0,
  atrMinMult:    0.5,
  atrMaxMult:    6.0,

  higherTf:      "15m",
  htfEmaFast:    9,
  htfEmaSlow:    21,
  sidewaysThresholdPct: 0.3,

  volSmaMultiplier: 0.8,

  riskPerTrade:        0.05,
  maxDailyLossPct:     0.03,
  maxTradesPerDay:     3,
  cooldownAfterLoss:   15,
  maxConsecLoss:       2,

  leverage:      1.0,
  interval:      "15m",
  checkInterval: 60_000,

  enabledComponents: ["Scalping", "Intraday", "Swing"],
  typeOverrides: { ...STANDARD_LEG_TYPE_OVERRIDES },

  trades:  "5-15 trade/minggu",
  winrate: "~55-60%",
  risk:    "Rendah",
};

const trendSurge = require("./trendSurgeProfile");
const breakoutStorm = require("./breakoutStormProfile");
const STRATEGIES = {
  TREND_SURGE: {
    ...trendSurge, signalType: trendSurge.name, dryRunOnly: true,
    interval: "5m", higherTf: "1d", riskPerTrade: trendSurge.risk, leverage: 1,
    enabledComponents: ["Intraday", "Swing"], maxPositions: 1, maxTradesPerDay: 4,
  },
  BREAKOUT_STORM: {
    ...breakoutStorm, signalType: breakoutStorm.name, dryRunOnly: true,
    interval: "1h", higherTf: "1d", riskPerTrade: breakoutStorm.riskPerPosition, leverage: 1,
    enabledComponents: ["Swing"], maxPositions: 1, maxTradesPerDay: 1,
  },


  // ─────────────────────────────────────────────
  // GROK_NEWS_TRADING — Dry-run-only macro-news experiment
  // ─────────────────────────────────────────────
  GROK_NEWS_TRADING: {
    name:          "GROK_NEWS_TRADING",
    label:         "Grok News Trading (dry-run only)",
    description:   "Dry-run-only Tier A/B news reaction. Grok determines entry, SL, and TP only after a fresh high-impact event.",

    emaFast:       20,
    emaSlow:       50,
    emaTrend:      0,
    rsiPeriod:     14,
    rsiOverbought: 70,
    rsiOversold:   30,
    rsiLongMin:    45,
    rsiLongMax:    75,
    rsiShortMin:   25,
    rsiShortMax:   55,
    atrPeriod:     14,
    atrMultiplier: 1.0,
    riskReward:    1.5,
    // BotEngine's ATR/price volatility floor. Keep it below 1% because BTC
    // 15m ATR is normally smaller; the news strategy's SL floor is configured
    // separately via GROK_NEWS_ATR_MIN_MULT.
    atrMinMult:    0.05,
    atrMaxMult:    8.0,
    higherTf:      "1h",
    htfEmaFast:    20,
    htfEmaSlow:    50,
    sidewaysThresholdPct: 0.2,
    volSmaMultiplier: 1.0,

    riskPerTrade:       0.01,
    maxDailyLossPct:    0.03,
    maxTradesPerDay:    4,
    cooldownAfterLoss:  60,
    maxConsecLoss:      2,
    minConfidenceEntry: 8,
    minConfidenceTpSl:  7,
    minRiskReward:      1.5,
    leverage:           1,
    interval:           "15m",
    checkInterval:      300_000,
    signalType:         "GROK_NEWS_TRADING",
    trades:             "Event-driven (fresh Tier A/B news only)",
    winrate:            "N/A — dry-run validation",
    risk:               "Controlled / event-driven",
  },

  // ─────────────────────────────────────────────
  // MEAN_REVERSION — BB Extremes (MINT Tier)
  // ─────────────────────────────────────────────
  MEAN_REVERSION: {
    name:          "MEAN_REVERSION",
    label:         "Mean Drift",
    description:   "MD-EMA20-4H-R3 · BTCUSDT daily trend + 4h mean retest, executed on the next 1h open. Backtest and dry-run only.",
    profileId:     "MD-EMA20-4H-R3",
    dryRunOnly:    true,

    emaFast:       9,
    emaSlow:       21,
    emaTrend:      50,

    rsiPeriod:     14,
    rsiOverbought: 75,
    rsiOversold:   25,
    rsiLongMin:    15,
    rsiLongMax:    25,
    rsiShortMin:   75,
    rsiShortMax:   85,

    atrPeriod:     14,
    atrMultiplier: 1.5,
    riskReward:    2.0,
    atrMinMult:    0.5,
    atrMaxMult:    6.0,

    higherTf:      "15m",
    htfEmaFast:    9,
    htfEmaSlow:    21,
    sidewaysThresholdPct: 0.3,

    volSmaMultiplier: 0.8,

    riskPerTrade:     0.05,
    maxDailyLossPct:  0.03,
    maxTradesPerDay:  3,
    cooldownAfterLoss: 15,
    maxConsecLoss:    2,

    leverage:      1.0,
    interval:      "15m",
    checkInterval: 60000,

    grokConfirmMinEntry: 8,
    grokConfirmMinTp:    7,

    signalType:    "MEAN_REVERSION",

    enabledComponents: ["Swing"],
    typeOverrides: {
      ...STANDARD_LEG_TYPE_OVERRIDES,
      Scalping: { ...STANDARD_LEG_TYPE_OVERRIDES.Scalping, mrSessionFilter: false },
    },

    bbPeriod:     20,
    minVolRatio:  0.7,
    bbStdDevA:    1.5,
    rsiOversoldA: 28,
    rsiOverboughtA: 72,
    bbStdDevB:    2.0,
    rsiOversoldB: 32,
    rsiOverboughtB: 68,
    mdAdxGateEnabled: true,
    mdObFvgEnabled:   true,
    mdAdxPeriod:      14,
    mdAdxBalanceMax:  20,
    mdAdxImbalanceMin: 25,
    mdAdxTransitionConfidenceMult: 0.75,
    mdConfluenceAtrMult: 0.5,
    mdNoConfluenceConfidenceMult: 0.7,
    mdWithConfluenceConfidenceBoost: 1.1,
    mdFvgScanBars:    30,
    mdFvgMinGapPct:   0.002,
    mdObLookback:     20,
    mdObDispMult:     1.5,

    trades:        "5-15 trade/minggu",
    winrate:       "~55-60%",
    risk:          "Rendah",
  },

  // ─────────────────────────────────────────────
  // GROK_AI_TRADING — Experimental / VAULT bonus
  // ─────────────────────────────────────────────
  GROK_AI_TRADING: {
    name:          "GROK_AI_TRADING",
    label:         "Grok AI Trading (experimental)",
    description:   "EXPERIMENTAL VAULT bonus: entry/TP/SL via Grok (xAI). Prefer GrokConfirm overlay on canonical strategies for production.",

    emaFast:       20,
    emaSlow:       50,
    emaTrend:      0,

    rsiPeriod:     14,
    rsiOverbought: 70,
    rsiOversold:   30,
    rsiLongMin:    50,
    rsiLongMax:    70,
    rsiShortMin:   30,
    rsiShortMax:   50,

    atrPeriod:     14,
    atrMultiplier: 1.0,
    riskReward:    1.2,
    atrMinMult:    1.0,
    atrMaxMult:    5.0,

    higherTf:      "1h",
    htfEmaFast:    20,
    htfEmaSlow:    50,
    sidewaysThresholdPct: 0.2,

    volSmaMultiplier: 1.0,

    riskPerTrade:        0.05,
    maxDailyLossPct:     0.05,
    maxTradesPerDay:     20,
    cooldownAfterLoss:   30,
    maxConsecLoss:       3,

    minConfidenceEntry:  8,
    minConfidenceTpSl: 7,
    minRiskReward:       1.2,

    leverage:      2,
    interval:      "15m",
    checkInterval: 600_000,

    signalType:    "GROK_AI_TRADING",

    trades:        "~144 eval/hari (10m cycle)",
    winrate:       "N/A (AI-driven)",
    risk:          "Sedang",
  },

};

// ─── Adaptive Fusion Foundry · single BOS/displacement profile ──────────────
STRATEGIES.AF_BOS_DISPLACEMENT = {
  name: "AF_BOS_DISPLACEMENT",
  label: "Adaptive Fusion",
  description: "BTCUSDT daily bias + 4h BOS/displacement, 1h execution, adaptive ATR/structure stop.",
  profileId: "AF-BOS-D1-H4-R1",
  interval: "1h",
  higherTf: "1d",
  riskPerTrade: 0.02,
  leverage: 1,
  maxDailyLossPct: 0.03,
  maxTradesPerDay: 1,
  dryRunOnly: true,
};

STRATEGIES.MEAN_DRIFT = {
  name: "MEAN_DRIFT",
  label: "Mean Drift",
  description: "MD-EMA20-4H-R3 · satu profil BTCUSDT untuk backtest dan dry-run.",
  profileId: "MD-EMA20-4H-R3",
  dryRunOnly: true,
};

// ─── Component keys — tier COMPONENT_BASE + component-specific knobs ─────────
STRATEGIES.SUPPLY_AND_DEMAND = {
  ...MD_COMPONENT_BASE,
  name: "SUPPLY_AND_DEMAND",
  label: "Supply and Demand",
  signalType: "MEAN_REVERSION",

  mdSdConfluenceAtrMult: 0.75,
  mdSdVolConfirmMult: 0.9,
  mdSdBaseConfidence: 0.62,
  mdSdZoneBoost: 0.18,
  mdSdVolBoost: 0.1,
  mdSdScanBars: 40,
  mdSdFvgMinGapPct: 0.0015,
  mdSdObLookback: 25,
  mdSdObDispMult: 1.3,
  minReversalBodyPct: 0.35,
  typeOverrides: {
    ...STANDARD_LEG_TYPE_OVERRIDES,
    Scalping: { ...STANDARD_LEG_TYPE_OVERRIDES.Scalping, sdSessionFilter: false },
  },
};
STRATEGIES.STATISTICAL_ARBITRAGE = {
  ...MD_COMPONENT_BASE,
  name: "STATISTICAL_ARBITRAGE",
  label: "Statistical Arbitrage",
  signalType: "MEAN_REVERSION",

  mdSaLookback: 40,
  mdSaEntryZ: 2.0, // Gelombang 2: band 2.0–2.5σ (post-patch analysis sweet spot)
  mdSaEntryZMax: 2.5, // Gelombang 1: cap |z| — 2.5+σ = breakout/momentum, not revert
  mdSaExitZ: 0.4,
  mdSaMinBars: 50,
  mdSaBaseConfidence: 0.58,
  mdSaZBoostPerUnit: 0, // Gelombang 1: flat confidence — zBoost anti-predictive on swing
  mdSaMaxConfidence: 0.95,
  mdSaUseVwapBlend: true,
  mdSaSkipHtfSideways: true, // REGIME_GATE: skip HTF 1w SIDEWAYS whipsaw
  // Legacy name mdSaHtfAlignGate — REGIME_GATE sideways skip (NOT directional align).
  // Prefer mdSaHtfRegimeGate; both alias the same behaviour in statisticalArbitrageEntry.
  mdSaHtfAlignGate: true,
  mdSaHtfRegimeGate: true,
  mdSaUseBenchmarkResidual: true, // Gelombang 2 #4: BTC-residual z when btcCloses wired
  mdSaExitAtMean: true, // Gelombang 2 #5: exit when |z| <= mdSaExitZ
  mdSaRequireTransitionRegime: true, // Sprint 20: SA Swing edge in daily TRANSITION band only
  typeOverrides: {
    ...STANDARD_LEG_TYPE_OVERRIDES,
    Scalping: { ...STANDARD_LEG_TYPE_OVERRIDES.Scalping, saSessionFilter: false },
  },
};
const DEFAULT_STRATEGY_KEY = "AF_BOS_DISPLACEMENT";

/** Merge canonical engine defaults with umbrella-only overrides when key is an alias. */
function resolveStrategyDefaults(strategyKey) {
  const raw = String(strategyKey || DEFAULT_STRATEGY_KEY).toUpperCase();
  const canonical = ingressNormalizeStrategyKey(raw);
  if (isRetiredStrategy(canonical)) return null;
  const engine = STRATEGIES[canonical];
  if (!engine) return null;
  const htfMode = getHtfMode(canonical);
  if (raw !== canonical && STRATEGIES[raw]) {
    return { ...engine, ...STRATEGIES[raw], htfMode };
  }
  return { ...engine, htfMode };
}

function getStrategy(overrideKey = null) {
  return resolveStrategyDefaults(overrideKey);
}

function listStrategies() {
  return Object.values(STRATEGIES).filter(s => !isRetiredStrategy(s.name)).map(s => ({
    key:         s.name,
    label:       s.label,
    description: s.description,
    signalType:  s.signalType,
    trades:      s.trades,
    winrate:     s.winrate,
    risk:        s.risk,
  }));
}

module.exports = {
  getStrategy,
  resolveStrategyDefaults,
  listStrategies,
  STRATEGIES,
  MD_COMPONENT_BASE,
  DEFAULT_LEG_TYPE_OVERRIDES,
  SCALP_GEOMETRY,
  INTRADAY_HOLD,
  SWING_HOLD,
  STANDARD_LEG_TYPE_OVERRIDES,
  DEFAULT_STRATEGY_KEY,
};
