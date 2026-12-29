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

test("regression: no profileId / feature flag off is byte-identical to legacy path", async () => {
  await withProfileFlag(null, async () => {
    const legacy = await runMultiTypeBacktest(baseOpts(), ["Swing"]);
    assert.ok(legacy.trades.length > 0, "baseline fixture should produce trades");
    assert.equal(legacy.meta.profile, undefined);
    assert.equal(legacy.perTypeStats.Swing.profile, undefined);
    assert.equal(legacy.perTypeStats.Swing.execAblation.profileRejections, undefined);

    const withIdFlagOff = await runMultiTypeBacktest(
      baseOpts({ config: { profileId: PROFILE_ID } }),
      ["Swing"],
    );
    assert.deepEqual(withIdFlagOff.trades, legacy.trades);
    assert.deepEqual(withIdFlagOff.stats, legacy.stats);
    assert.deepEqual(withIdFlagOff.equity, legacy.equity);
    assert.equal(withIdFlagOff.meta.profile, undefined);
    assert.equal(
      Object.prototype.hasOwnProperty.call(withIdFlagOff.perTypeStats.Swing.execAblation, "profileRejections"),
      false,
    );

    // Flag explicitly "false" behaves like unset even for invalid profile/symbol.
    await withProfileFlag("false", async () => {
      const bad = await runMultiTypeBacktest(
        { ...baseOpts({ config: { profileId: PROFILE_ID } }), symbol: "ETHUSDT" },
        ["Swing"],
      );
      assert.deepEqual(bad.trades, legacy.trades);
    });

    // Flag ON but no profileId must remain byte-identical to the legacy path.
    await withProfileFlag("true", async () => {
      const flagOnNoProfile = await runMultiTypeBacktest(baseOpts(), ["Swing"]);
      assert.deepEqual(flagOnNoProfile.trades, legacy.trades);
      assert.deepEqual(flagOnNoProfile.stats, legacy.stats);
      assert.equal(flagOnNoProfile.meta.profile, undefined);
    });
  });
});

test("profile backtest integration: TREND_FOLLOWING Swing metadata, levels, sizing, risk applied once", async () => {
  await withProfileFlag("true", async () => {
    const result = await runProfile(PROFILE_ID);
    assert.ok(result.trades.length > 0, "profile fixture should open trades");
    const profileMeta = result.meta.profile;
    assert.equal(profileMeta.active, true);
    assert.equal(profileMeta.profileId, PROFILE_ID);
    assert.equal(profileMeta.profileVersion, 1);
    assert.equal(profileMeta.baseRiskFraction, 0.0035);
    assert.equal(profileMeta.transitionMultiplier, 0.75);
    assert.equal(profileMeta.effectiveRiskFraction, 0.002625);
    assert.equal(profileMeta.exitMode, "full_sl_tp");
    assert.equal(profileMeta.managementMode, "full_sl_tp");
    assert.equal(typeof profileMeta.configHash, "string");
    assert.equal(profileMeta.configHash.length, 64);
    assert.ok(profileMeta.evaluated > 0);
    assert.ok(profileMeta.ready >= result.trades.length);
    assert.ok(profileMeta.rejections && profileMeta.rejections.PROFILE_WARMUP > 0);
    assert.equal(result.perTypeStats.Swing.profile.profileId, PROFILE_ID);

    const first = result.trades[0];
    for (const trade of result.trades) {
      assert.equal(trade.profileId, PROFILE_ID);
      assert.equal(trade.profileVersion, 1);
      assert.equal(trade.profileConfigHash.length, 64);
      assert.equal(trade.regimeD1, "TRANSITION");
      assert.ok(trade.dailyStrengthD1 >= 0.5 && trade.dailyStrengthD1 < 0.8);
      assert.ok(trade.weeklyAdx >= 25);
      assert.ok(trade.atr4h > 0);
      assert.equal(trade.baseRiskFraction, 0.0035);
      assert.equal(trade.transitionMultiplier, 0.75);
      assert.equal(trade.effectiveRiskFraction, 0.002625);
      assert.equal(trade.exitMode, "full_sl_tp");
      assert.equal(trade.managementMode, "full_sl_tp");
      assert.ok(Array.isArray(trade.reasonCodes));
      assert.equal(trade.referenceEntry, trade.entry);

      const sign = trade.side === "LONG" ? 1 : -1;
      const expectedTp = quantizePriceToTick(trade.entry + sign * 0.05 * trade.entry, CONTRACT.tickSize, "nearest");
      const expectedSl = quantizePriceToTick(trade.entry - sign * trade.stopDistance, CONTRACT.tickSize, "nearest");
      assert.equal(trade.initialTakeProfit, expectedTp);
      assert.equal(trade.initialStopLoss, expectedSl);
      assert.ok(Math.abs(trade.initialStopLoss - trade.sl) < 1e-9);
      assert.ok(Math.abs(trade.initialTakeProfit - trade.tp) < 1e-9);
      const stopDistance = Math.abs(trade.entry - trade.initialStopLoss);
      const tpDistance = Math.abs(trade.initialTakeProfit - trade.entry);
      assert.ok(stopDistance / trade.entry >= 0.01 - 1e-12);
      assert.ok(stopDistance / trade.entry <= 0.05 + 1e-12);
      assert.ok(Math.abs(trade.plannedRR - Number((tpDistance / stopDistance).toFixed(6))) < 1e-6);
      // Quantity floored to stepSize, recomputed risk <= risk budget, never MIN_LOT bumped.
      assert.ok(Math.abs(trade.quantity / CONTRACT.stepSize - Math.round(trade.quantity / CONTRACT.stepSize)) < 1e-9);
      assert.equal(trade.size, trade.quantity);
      assert.ok(Math.abs(trade.riskAfterRounding - trade.quantity * stopDistance) < 1e-6);
      assert.ok(trade.riskAfterRounding <= trade.riskBudget + 1e-9);
      assert.ok(trade.quantity * trade.entry >= CONTRACT.minNotional);
    }

    // First trade opens with initial capital 100,000: budget = 100000 × 0.002625 = 262.5
    assert.equal(first.riskBudget, 262.5);
    assert.equal(first.riskAfterRounding <= 262.5, true);
    // Not double-scaled (0.00196875) and not risk-ladder share.
    assert.notEqual(first.effectiveRiskFraction, 0.00196875);
    assert.notEqual(first.effectiveRiskFraction, 0.015);
    // Typed reasons recorded for rejected bars.
    assert.ok(profileMeta.rejections.PROFILE_REGIME_NOT_TRANSITION > 0);
  });
});

test("P1 Swing uses a bounded 2.5 ATR stop and TP8 on the existing backtest engine only", async () => {
  const profileId = "BTC_SWING_TP8_TRANSITION_V1";
  await withProfileFlag("true", async () => {
    const result = await runProfile(profileId);
    assert.ok(result.trades.length > 0);
    const { mapTradeRow, mlDatasetColumns } = require("../scripts/dataset-expand/lib/runDatasetExpand");
    const { csvRowToEntryContext } = require("../scripts/ml/bootstrap-from-walkforward-csv");
    const first = mapTradeRow(result.trades[0], "BTCUSDT", 0, "TREND_FOLLOWING", "Swing");
    const fields = mlDatasetColumns("TREND_FOLLOWING");
    const exported = Object.fromEntries(fields.map(([key, name]) => [name, first[key]]));
    const ctx = csvRowToEntryContext(exported);
    assert.deepEqual(ctx.missing, []);
    assert.equal(ctx.adxValue, result.trades[0].weeklyAdx);
    assert.equal(ctx.plannedRR, result.trades[0].plannedRR);
    assert.ok(Date.parse(exported["Label Available At"]) > Date.parse(exported["Decision Time"]));
    for (const t of result.trades) {
      const sign = t.side === "LONG" ? 1 : -1;
      const gap = Math.min(t.entry * 0.05, Math.max(t.entry * 0.01, t.atr4h * 2.5));
      assert.equal(t.profileId, profileId);
      assert.ok(Math.abs(t.sl - (t.entry - sign * gap)) <= CONTRACT.tickSize / 2 + 1e-9);
      assert.ok(Math.abs(t.tp - t.entry * (1 + sign * 0.08)) <= CONTRACT.tickSize / 2 + 1e-9);
      assert.ok(Math.abs(t.effectiveRiskFraction - 0.002625) < 1e-12);
      assert.equal(t.htfAdx, t.weeklyAdx);
      assert.ok(t.volumeRatio >= 1);
      assert.ok(Number.isFinite(Date.parse(t.decisionAt)));
    }
  });
});

test("reference profile backtest: TP 8%, stop 1×ATR4H, risk 0.002625 once", async () => {
  await withProfileFlag("true", async () => {
    const result = await runProfile(REFERENCE_ID);
    assert.ok(result.trades.length > 0);
    for (const trade of result.trades) {
      assert.equal(trade.profileId, REFERENCE_ID);
      const sign = trade.side === "LONG" ? 1 : -1;
      const expectedTp = quantizePriceToTick(trade.entry + sign * 0.08 * trade.entry, CONTRACT.tickSize, "nearest");
      assert.equal(trade.initialTakeProfit, expectedTp);
      const expectedStopDist = Math.abs(trade.entry - quantizePriceToTick(
        trade.entry - sign * trade.atr4h, CONTRACT.tickSize, "nearest"
      ));
      assert.ok(Math.abs(trade.stopDistance - expectedStopDist) < 1e-6);
      assert.equal(trade.effectiveRiskFraction, 0.002625);
      const tpDist = Math.abs(trade.initialTakeProfit - trade.entry);
      assert.ok(Math.abs(trade.plannedRR - Number((tpDist / trade.stopDistance).toFixed(6))) < 1e-6);
    }
  });
});

test("run-level profile rejections: symbol, trade type/multiple legs, strategy, unknown profile", async () => {
  await withProfileFlag("true", async () => {
    // Wrong symbol
    await assert.rejects(
      runMultiTypeBacktest(
        { ...baseOpts({ config: { profileId: PROFILE_ID } }), symbol: "ETHUSDT" },
        ["Swing"],
      ),
      (err) => err.code === "PROFILE_SYMBOL_UNSUPPORTED",
    );
    // Multiple active legs (Swing + Intraday)
    await assert.rejects(
      runMultiTypeBacktest(
        {
          ...baseOpts({ config: { profileId: PROFILE_ID, activeTypes: ["Swing", "Intraday"] } }),
          entryCandles: { Swing: DATASET.h4, Intraday: [] },
        },
        ["Swing", "Intraday"],
      ),
      (err) => err.code === "PROFILE_TRADE_TYPE_CONFLICT",
    );
    // Non-TREND_FOLLOWING strategy
    await assert.rejects(
      runMultiTypeBacktest(
        {
          ...baseOpts({ config: { profileId: PROFILE_ID } }),
          strategyKey: "MEAN_REVERSION",
        },
        ["Swing"],
      ),
      (err) => err.code === "PROFILE_TRADE_TYPE_CONFLICT",
    );
    // Unknown profile id
    await assert.rejects(
      runProfile("BTC_SWING_UNKNOWN_V9"),
      (err) => err.code === "PROFILE_DISABLED",
    );
    // Single-TF runRealBacktest path validation also rejects wrong type
    await assert.rejects(
      runRealBacktest({
        entryCandles: DATASET.h4,
        htfCandles: DATASET.weekly,
        dailyCandles: DATASET.daily,
        symbol: "BTCUSDT",
        strategyKey: "TREND_FOLLOWING",
        config: { ...AUDIT_CONFIG, profileId: PROFILE_ID, tradeType: "Intraday" },
      }),
      (err) => err.code === "PROFILE_TRADE_TYPE_CONFLICT",
    );
  });
});

test("single-TF runRealBacktest supports explicit Swing profile opt-in", async () => {
  await withProfileFlag("true", async () => {
    const result = await runRealBacktest({
      entryCandles: DATASET.h4,
      htfCandles: DATASET.weekly,
      dailyCandles: DATASET.daily,
      symbol: "BTCUSDT",
      strategyKey: "TREND_FOLLOWING",
      capital: 100000,
      enableFees: true,
      enableSlippage: false,
      contract: CONTRACT,
      config: {
        ...AUDIT_CONFIG,
        profileId: PROFILE_ID,
        tradeType: "Swing",
        higherTf: "1w",
        entryTf: "4h",
      },
    });
    assert.ok(result.trades.length > 0);
    assert.equal(result.meta.profile.profileId, PROFILE_ID);
    assert.equal(result.trades[0].effectiveRiskFraction, 0.002625);
  });
});

test("unit cases 8 & 9: same-bar SL+TP precedence is SL; gap through stop closes at stop in replay", async () => {
  await withProfileFlag("true", async () => {
    const base = await runProfile(PROFILE_ID);
    const first = base.trades[0];
    const entryIdx = DATASET.h4.findIndex(
      (c) => new Date(c.timestamp).toISOString() === first.openTime,
    );
    assert.ok(entryIdx >= 0);
    const nextIdx = entryIdx + 1;

    // Case 8: next candle touches both SL and TP → SL checked first.
    const bothH4 = DATASET.h4.map((c, i) => (i === nextIdx
      ? {
          ...c,
          high: Math.max(c.high, first.tp * 1.01),
          low: Math.min(c.low, first.sl * 0.99),
        }
      : c));
    const bothResult = await runProfile(PROFILE_ID, { dataset: { ...DATASET, h4: bothH4 } });
    const bothFirst = bothResult.trades[0];
    assert.equal(bothFirst.openTime, first.openTime);
    assert.equal(bothFirst.reason, "SL");
    assert.equal(bothFirst.exit, first.sl);

    // Case 9: candle gaps past SL — replay still exits via SL at the stop level
    // (conservative price model; exchange partial fills are modeled through
    // contract step/minQty quantization in the planner, not by inventing fills).
    const gapOpen = first.sl * 0.98;
    const gapH4 = DATASET.h4.map((c, i) => (i === nextIdx
      ? {
          ...c,
          open: gapOpen,
          high: gapOpen * 1.005,
          low: gapOpen * 0.99,
          close: gapOpen * 0.995,
        }
      : c));
    const gapResult = await runProfile(PROFILE_ID, { dataset: { ...DATASET, h4: gapH4 } });
    const gapFirst = gapResult.trades[0];
    assert.equal(gapFirst.openTime, first.openTime);
    assert.equal(gapFirst.reason, "SL");
    assert.equal(gapFirst.exit, first.sl);
    assert.ok(gapFirst.pnl < 0);
  });
});

test("profile CSV export: new audit columns appended at END with snapshot/hash; legacy header unchanged", async () => {
  await withProfileFlag("true", async () => {
    const profileRun = await runProfile(PROFILE_ID);
    const profileTrade = profileRun.trades[0];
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
    const legacyRun = await withProfileFlag(null, () => runMultiTypeBacktest(baseOpts(), ["Swing"]));
    const legacyRecord = {
      ...record,
      id: 8,
      trades_data: [legacyRun.trades[0]],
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
