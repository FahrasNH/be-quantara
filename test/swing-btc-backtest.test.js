"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  runMultiTypeBacktest,
  runRealBacktest,
} = require("../src/modules/backtest/services/RealStrategyBacktestService");
const {
  mapBacktestTrade,
  exportBacktests,
} = require("../src/modules/backtest/services/BacktestCsvService");
const {
  PROFILE_EXPORT_COLUMNS,
  ADMIN_TRADE_EXPORT_COLUMNS,
  FULL_EXPORT_GEOMETRY_COLUMNS,
  ML_FIELD_SETS,
} = require("../src/shared/csv/tradeExportCsv");
const {
  SWING_BTC_PROFILE_FLAG_ENV,
  computeSwingBtcConfigHash,
} = require("../src/core/strategy-engine/ts/swingBtcProfiles");
const {
  quantizePriceToTick,
  managementModeFromTpMode,
} = require("../src/core/strategy-engine/ts/swingBtcPlanner");
const { resolveSwingBtcProfileActivation } = require("../src/core/strategy-engine/ts/swingBtcProfiles");
const {
  createSwingBtcProfileContext,
} = require("../src/core/strategy-engine/ts/swingBtcProfileAdapter");
const BotEngine = require("../src/modules/trading/application/BotEngine");
const { isDuplicate, _resetForTests: resetSignalIdempotency } = require("../src/core/signal-engine/signalIdempotency");

const H4 = 4 * 3600 * 1000;
const DAY = 24 * 3600 * 1000;
const WEEK = 7 * DAY;
const START = Date.UTC(2023, 0, 2); // Monday

/**
 * Deterministic synthetic BTC dataset: weekly uptrend (EMA9>EMA21>EMA50,
 * ADX14>>25), daily D−1 strength in the TRANSITION band, and 4h fresh
 * Donchian breakouts with ATR% >= 0.8 and above-SMA volume.
 */
function makeSyntheticBtc({ days = 700, seed = 123456789 } = {}) {
  let s = seed;
  const rnd = () => {
    s = (1103515245 * s + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const gauss = () => rnd() + rnd() + rnd() + rnd() - 2;
  const h4 = [];
  let p = 100;
  const total = days * 6;
  for (let i = 0; i < total; i++) {
    const ts = START + i * H4;
    const phase = i % 120;
    let drift = 0.00025;
    let rangeMult = 1;
    let volMult = 1;
    if (phase >= 90) {
      drift = 0.00025 * 0.15;
      rangeMult = 0.75;
    }
    if (phase === 119) {
      drift = 0;
      rangeMult = 1.4;
      volMult = 2.2;
    }
    const o = p;
    let c = p * (1 + drift + gauss() * 0.0025);
    if (phase === 119) c = p * 1.018;
    const spread = p * 0.01 * rangeMult * (0.7 + rnd() * 0.6);
    const hi = Math.max(o, c) + spread * 0.5;
    const lo = Math.min(o, c) - spread * 0.5;
    h4.push({
      timestamp: ts,
      date: new Date(ts).toISOString(),
      open: o,
      high: hi,
      low: lo,
      close: c,
      volume: 1000 * volMult * (0.8 + rnd() * 0.4),
    });
    p = c;
  }
  const weekly = [];
  for (let wi = 0; wi < Math.floor(days / 7); wi++) {
    const ws = START + wi * WEEK;
    const bars = h4.filter((c) => c.timestamp >= ws && c.timestamp < ws + WEEK);
    if (!bars.length) continue;
    weekly.push({
      timestamp: ws,
      date: new Date(ws).toISOString(),
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      volume: bars.reduce((sum, b) => sum + b.volume, 0),
    });
  }
  const daily = [];
  for (let di = 0; di < days; di++) {
    const ds = START + di * DAY;
    const bars = h4.filter((c) => c.timestamp >= ds && c.timestamp < ds + DAY);
    if (!bars.length) continue;
    daily.push({
      timestamp: ds,
      date: new Date(ds).toISOString(),
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      volume: bars.reduce((sum, b) => sum + b.volume, 0),
    });
  }
  return { h4, weekly, daily };
}

const DATASET = makeSyntheticBtc();
const CONTRACT = { tickSize: 0.1, stepSize: 0.001, minQty: 0.001, minNotional: 5 };
const PROFILE_ID = "BTC_SWING_TP5_TRANSITION_V1";
const REFERENCE_ID = "BTC_SWING_TP8_ATR1_REFERENCE";
const AUDIT_CONFIG = Object.freeze({
  tpMode: "fixed",
  pairSlMultiplier: 1,
  simulateFunding: false,
  minEdgeFeeMultiple: 0,
  typeOverrides: {
    Swing: {
      riskPerTrade: 0.0035,
      adxMinStrength: 25,
      retestEntryEnabled: false,
      makerEntry: false,
    },
  },
  activeTypes: ["Swing"],
});

function withProfileFlag(value, fn) {
  const prev = process.env[SWING_BTC_PROFILE_FLAG_ENV];
  if (value == null) delete process.env[SWING_BTC_PROFILE_FLAG_ENV];
  else process.env[SWING_BTC_PROFILE_FLAG_ENV] = value;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev == null) delete process.env[SWING_BTC_PROFILE_FLAG_ENV];
      else process.env[SWING_BTC_PROFILE_FLAG_ENV] = prev;
    });
}

function baseOpts({ config = {}, contract = CONTRACT, dataset = DATASET } = {}) {
  return {
    entryCandles: { Swing: dataset.h4 },
    htfCandles: { Swing: dataset.weekly },
    dailyCandles: dataset.daily,
    symbol: "BTCUSDT",
    strategyKey: "TREND_FOLLOWING",
    capital: 100000,
    enableFees: true,
    enableSlippage: false,
    contract,
    config: { ...AUDIT_CONFIG, ...config },
  };
}

async function runProfile(profileId = PROFILE_ID, optsOverride = {}) {
  return runMultiTypeBacktest(
    baseOpts({ ...optsOverride, config: { ...AUDIT_CONFIG, profileId, ...(optsOverride.config || {}) } }),
    ["Swing"],
  );
}

test("archived Swing profiles cannot restart a retired engine, including via feature flags", async () => {
  for (const flag of [null, "true"]) {
    await withProfileFlag(flag, async () => {
      await assert.rejects(runProfile(PROFILE_ID), /not found/);
      await assert.rejects(runProfile("BTC_SWING_TP8_TRANSITION_V1"), /not found/);
      await assert.rejects(runRealBacktest(baseOpts()), /not found/);
    });
  }
});

test("profile CSV export: new audit columns appended at END with snapshot/hash; legacy header unchanged", async () => {
  await withProfileFlag("true", async () => {
    // A historical trade can still be exported after the producing engine is retired.
    const profileTrade = {
      strategyKey: "TREND_FOLLOWING", profileId: PROFILE_ID, profileVersion: 1,
      profileConfigHash: "a".repeat(64), regimeD1: "TRANSITION", weeklyAdx: 31,
      entry: 100, initialStopLoss: 95, initialTakeProfit: 105, quantity: 2,
      exitMode: "full_sl_tp", managementMode: "full_sl_tp",
      effectiveRiskFraction: 0.002625, baseRiskFraction: 0.0035, side: "LONG",
      openTime: "2024-01-01T00:00:00.000Z", closeTime: "2024-01-02T00:00:00.000Z",
    };
    const record = {
      id: 7,
      symbol: "BTCUSDT",
      strategy_key: "TREND_FOLLOWING",
      exchange: "bitget",
      config: { exchange: "bitget", strategyKey: "TREND_FOLLOWING" },
      trades_data: [profileTrade],
    };
    const row = mapBacktestTrade(profileTrade, {
      backtestId: 7,
      symbol: "BTCUSDT",
      strategy: "TREND_FOLLOWING",
      exchange: "bitget",
      sessionId: "BT-7",
      userLabel: "Backtest",
    }, 0);
    assert.equal(row.profileId, PROFILE_ID);
    assert.equal(row.profileVersion, 1);
    assert.equal(row.profileConfigHash, profileTrade.profileConfigHash);
    assert.equal(row.profileConfigHash.length, 64);
    assert.equal(row.profileEffectiveRiskFraction, 0.002625);
    assert.equal(row.profileBaseRiskFraction, 0.0035);
    assert.equal(row.profileExitMode, "full_sl_tp");
    assert.equal(row.profileManagementMode, "full_sl_tp");
    assert.equal(row.profileEntryPrice, profileTrade.entry);
    assert.equal(row.profileInitialStopLoss, profileTrade.initialStopLoss);
    assert.equal(row.profileInitialTakeProfit, profileTrade.initialTakeProfit);
    assert.equal(row.profileQuantity, profileTrade.quantity);
    assert.equal(row.profileRegimeD1, "TRANSITION");
    assert.equal(row.profileWeeklyAdx, profileTrade.weeklyAdx);

    const profileCsv = exportBacktests([record], "trades");
    const lines = profileCsv.split("\n");
    const headerLine = lines.find((l) => l.startsWith("ID,"));
    const header = headerLine.split(",");
    assert.ok(header.includes("Profile ID"));
    assert.ok(header.includes("Profile Config Hash"));
    const lastProfileHeader = header.slice(-PROFILE_EXPORT_COLUMNS.length);
    assert.deepEqual(
      lastProfileHeader,
      PROFILE_EXPORT_COLUMNS.map(([, label]) => label),
    );
    assert.ok(profileCsv.includes(profileTrade.profileConfigHash));

    // Legacy trade (no profile metadata) keeps old column set/order (no profile cols).

    const legacyRecord = {
      ...record,
      id: 8,
      trades_data: [{ strategyKey: "TREND_FOLLOWING", side: "LONG", entry: 100 }],
    };
    const legacyCsv = exportBacktests([legacyRecord], "trades");
    const legacyHeader = legacyCsv.split("\n").find((l) => l.startsWith("ID,")).split(",");
    const expectedLegacyCount =
      ADMIN_TRADE_EXPORT_COLUMNS.length
      + FULL_EXPORT_GEOMETRY_COLUMNS.length
      + ML_FIELD_SETS.TREND_FOLLOWING.length;
    assert.equal(legacyHeader.length, expectedLegacyCount);
    assert.ok(!legacyHeader.includes("Profile ID"));
    // Profile columns append strictly at the end; prefix remains the legacy schema.
    assert.equal(header.length, expectedLegacyCount + PROFILE_EXPORT_COLUMNS.length);
    assert.deepEqual(header.slice(0, expectedLegacyCount), legacyHeader);
  });
});

test("unit case 10: BotEngine profile hook is flag-gated, uses closed snapshot, no double multiplier / no min-lot bump", async () => {
  // BotEngine hook resolution on a minimal prototype receiver (no network/DB).
  const fakeEngine = (overrides = {}) => {
    const engine = Object.create(BotEngine.prototype);
    engine.config = {
      strategyKey: "TREND_FOLLOWING",
      signalType: "TREND_FOLLOWING",
      interval: "4h",
      entryTf: "4h",
      tradeType: "Swing",
      symbol: "BTCUSDT",
      tpMode: "partial",
      feeRate: 0.0006,
      makerFeeRate: 0.0002,
      minEdgeFeeMultiple: 0,
      typeOverrides: { Swing: { riskPerTrade: 0.0035, profileId: PROFILE_ID } },
      ...overrides,
    };
    engine.state = { lastSwingBtcProfileRejection: null };
    engine._lastCandles = DATASET.h4;
    engine._log = () => {};
    return engine;
  };

  await withProfileFlag(null, async () => {
    const off = BotEngine.prototype._resolveSwingBtcProfileRequest.call(fakeEngine());
    assert.equal(off, null, "flag off must ignore profileId completely");
  });
  for (const flag of [null, "true"]) {
    await withProfileFlag(flag, async () => {
      const engine = fakeEngine({ profileId: "BTC_SWING_TP8_TRANSITION_V1" });
      const request = engine._resolveSwingBtcProfileRequest();
      assert.equal(request.active, false);
      assert.equal(request.reasonCode, "PROFILE_BACKTEST_ONLY");
    });
  }

  await withProfileFlag("true", async () => {
    const req = BotEngine.prototype._resolveSwingBtcProfileRequest.call(fakeEngine());
    assert.equal(req.active, true);
    assert.equal(req.context.profileId, PROFILE_ID);
    assert.equal(req.context.baseRiskFraction, 0.0035);
    assert.equal(req.context.effectiveRiskFraction, 0.002625);
    // Actual tpMode retained; never silently forced to fixed/full.
    assert.equal(req.context.managementMode, "partial_sl_plus");

    const wrongSymbol = BotEngine.prototype._resolveSwingBtcProfileRequest.call(
      fakeEngine({ symbol: "ETHUSDT" }),
    );
    assert.equal(wrongSymbol.active, false);
    assert.equal(wrongSymbol.reasonCode, "PROFILE_SYMBOL_UNSUPPORTED");

    const scalping = BotEngine.prototype._resolveSwingBtcProfileRequest.call(
      fakeEngine({ profileId: PROFILE_ID, interval: "5m", entryTf: "5m", tradeType: "Scalping" }),
    );
    assert.equal(scalping.active, false);
    assert.equal(scalping.reasonCode, "PROFILE_TRADE_TYPE_CONFLICT");

    // Plan from a closed snapshot at the execution price: 100k / ATR 1k.
    const snapshot = {
      signalAt: Date.UTC(2025, 0, 6, 0, 0, 0),
      signalClose: 100000,
      atr4h: 1000,
      weeklyAdx: 30,
      weeklyClose: 105000,
      weeklyEma9: 102000,
      weeklyEma21: 100000,
      weeklyEma50: 95000,
      weeklyBars: 80,
      weeklyClosed: true,
      dailyStrengthD1: 0.65,
      dailyWarmup: false,
      dailyStale: false,
      volume: 1500,
      volumeSMA: 1000,
      contract: CONTRACT,
      managementMode: "partial_sl_plus",
    };
    const plan = BotEngine.prototype._planSwingBtcProfileFromSnapshot.call(fakeEngine(), {
      profileContext: req.context,
      snapshot,
      side: "LONG",
      entryPrice: 100000,
      equity: 1000,
    });
    assert.equal(plan.status, "READY");
    assert.equal(plan.initialStopLoss, 97500);
    assert.equal(plan.initialTakeProfit, 105000);
    assert.equal(plan.plannedRR, 2);
    assert.equal(plan.quantity, 0.001);
    assert.equal(plan.riskBudget, 2.625);
    assert.equal(plan.effectiveRiskFraction, 0.002625);

    // Small equity / minQty larger than budget → rejected, never silently bumped.
    const rejected = BotEngine.prototype._planSwingBtcProfileFromSnapshot.call(fakeEngine(), {
      profileContext: req.context,
      snapshot: { ...snapshot, contract: { tickSize: 0.1, stepSize: 0.001, minQty: 0.01 } },
      side: "LONG",
      entryPrice: 100000,
      equity: 1000,
    });
    assert.equal(rejected.status, "REJECTED");
    assert.equal(rejected.reasonCode, "PROFILE_RISK_LIMIT");

    // Same-side duplicate signals within TTL are dropped (restart/retry guard).
    resetSignalIdempotency();
    const sig = {
      symbol: "BTCUSDT",
      strategy: "TREND_FOLLOWING",
      candleOpenTime: 1735689600000,
      direction: "LONG",
    };
    assert.equal(isDuplicate(sig), false);
    assert.equal(isDuplicate(sig), true);
    assert.equal(isDuplicate({ ...sig, direction: "SHORT" }), false);
    resetSignalIdempotency();
  });
});

test("activation adapter / config hash helper: profile context validation", () => {
  const activation = resolveSwingBtcProfileActivation({
    profileId: PROFILES_ID(),
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    symbol: "BTC/USDT:USDT",
    activeTypes: ["Swing"],
    env: { BTC_SWING_PROFILE_FLAG_ENABLED: "true" },
  });
  // Missing/wrong env flag must stay inactive
  assert.equal(activation.active, false);

  const ok = resolveSwingBtcProfileActivation({
    profileId: PROFILES_ID(),
    strategyKey: "TREND_FOLLOWING",
    tradeType: "Swing",
    symbol: "BTC/USDT:USDT",
    activeTypes: ["Swing"],
    env: { [SWING_BTC_PROFILE_FLAG_ENV]: "true" },
  });
  assert.equal(ok.active, true);
  assert.equal(ok.canonicalSymbol, "BTCUSDT");
  const ctx = createSwingBtcProfileContext(ok, {
    config: { tpMode: "fixed", minEdgeFeeMultiple: 0 },
    legOverrides: { riskPerTrade: 0.0035 },
    managementMode: managementModeFromTpMode("fixed"),
  });
  assert.equal(ctx.baseRiskFraction, 0.0035);
  assert.equal(ctx.effectiveRiskFraction, 0.002625);
  assert.equal(ctx.managementMode, "full_sl_tp");
  assert.equal(ctx.minEdgeFeeMultiple, 0);
  assert.equal(ctx.profileConfigHash, computeSwingBtcConfigHash({
    profileId: ctx.profileId,
    profileVersion: ctx.profileVersion,
    profile: {
      atrStopMultiple: ctx.profile.atrStopMultiple,
      minStopPct: ctx.profile.minStopPct,
      maxStopPct: ctx.profile.maxStopPct,
      takeProfitPct: ctx.profile.takeProfitPct,
      baseRiskFraction: ctx.profile.baseRiskFraction,
      transitionMultiplier: ctx.profile.transitionMultiplier,
      weeklyAdxMin: ctx.profile.weeklyAdxMin,
      atrMinPct: ctx.profile.atrMinPct,
      minVolRatio: ctx.profile.minVolRatio,
    },
    baseRiskFraction: ctx.baseRiskFraction,
    transitionMultiplier: ctx.transitionMultiplier,
    effectiveRiskFraction: ctx.effectiveRiskFraction,
    minEdgeFeeMultiple: ctx.minEdgeFeeMultiple,
    managementMode: ctx.managementMode,
    contract: ctx.contract || null,
  }));
});

function PROFILES_ID() {
  return "BTC_SWING_TP5_TRANSITION_V1";
}
