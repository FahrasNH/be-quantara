"use strict";

/**
 * Regression: partial/empty client typeOverrides must not wipe SSOT atrGateRelative.
 * Root cause of via-api SMC Scalping 100% ATR gate rejects after deploy 3236842.
 */

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const {
  mergeTypeOverrides,
  mergeBacktestCfg,
  resolveEffectiveTpMode,
  resolveBacktestStrategyDefaults,
} = require("../src/modules/backtest/services/RealStrategyBacktestService");
const { resolveStrategyDefaults } = require("../src/config/strategyDefaults");

describe("mergeTypeOverrides", () => {
  test("empty override keeps base Scalping atrGateRelative", () => {
    const base = {
      Scalping: { atrMinMult: 0.15, atrGateRelative: true, atrRelMin: 0.4, atrRelMax: 4.0 },
      Intraday: { atrMinMult: 0.4 },
      Swing: { atrMinMult: 0.8 },
    };
    const merged = mergeTypeOverrides(base, {});
    assert.equal(merged.Scalping.atrGateRelative, true);
    assert.equal(merged.Scalping.atrMinMult, 0.15);
    assert.equal(merged.Intraday.atrMinMult, 0.4);
    assert.equal(merged.Swing.atrMinMult, 0.8);
  });

  test("partial Scalping {} keeps atrGateRelative (dataset-expand bug)", () => {
    const base = {
      Scalping: { atrMinMult: 0.15, atrGateRelative: true, atrRelMin: 0.4, atrRelMax: 4.0 },
      Intraday: { atrMinMult: 0.4 },
    };
    const merged = mergeTypeOverrides(base, { Scalping: {} });
    assert.equal(merged.Scalping.atrGateRelative, true);
    assert.equal(merged.Scalping.atrMinMult, 0.15);
    assert.equal(merged.Intraday.atrMinMult, 0.4);
  });

  test("client override wins on conflict", () => {
    const merged = mergeTypeOverrides(
      { Scalping: { atrMinMult: 0.15, atrGateRelative: true } },
      { Scalping: { atrMinMult: 0.2 } },
    );
    assert.equal(merged.Scalping.atrMinMult, 0.2);
    assert.equal(merged.Scalping.atrGateRelative, true);
  });
});

describe("mergeBacktestCfg preserves SMC SSOT under FE/CLI poison payloads", () => {
  const feeModel = { makerFeeRate: 0.0002, fundingRate8h: 0 };

  test("FE typeOverrides:{} + atrGateRelative:false still yields relative Scalping gate after leg spread", () => {
    const base = resolveStrategyDefaults("MEAN_REVERSION");
    const cfg = mergeBacktestCfg(base, {
      atrGateRelative: false,
      typeOverrides: {},
      rsiOversoldA: 25,
    }, feeModel);

    assert.equal(cfg.typeOverrides.Scalping.atrGateRelative, true);
    assert.equal(cfg.typeOverrides.Scalping.atrMinMult, 0.15);

    const typeConfig = {
      ...cfg,
      ...(cfg.typeOverrides.Scalping || {}),
    };
    assert.equal(typeConfig.atrGateRelative, true);

    const compAtr = cfg.typeOverrides.Scalping || {};
    const gateRelative = compAtr.atrGateRelative ?? typeConfig.atrGateRelative ?? false;
    assert.equal(gateRelative, true);
  });

  test("dataset-expand { Scalping: {} } does not fall back to absolute 0.8 floor", () => {
    const base = resolveStrategyDefaults("MEAN_REVERSION");
    const cfg = mergeBacktestCfg(base, { typeOverrides: { Scalping: {} } }, feeModel);
    assert.equal(cfg.typeOverrides.Scalping.atrGateRelative, true);
    assert.equal(cfg.typeOverrides.Intraday.atrMinMult, 0.4);
    assert.equal(cfg.typeOverrides.Swing.atrMinMult, 0.8);
  });
});

describe("backtest tpMode precedence", () => {
  test("explicit Fixed TP overrides a partial leg default", () => {
    assert.equal(resolveEffectiveTpMode({
      requestedTpMode: "fixed",
      legTpMode: "partial",
      strategyTpMode: undefined,
    }), "full");
  });

  test("explicit Partial mode remains partial", () => {
    assert.equal(resolveEffectiveTpMode({
      requestedTpMode: "partial",
      legTpMode: "partial",
      strategyTpMode: "full",
    }), "partial");
  });

  test("without an explicit run mode, Wyckoff keeps its partial leg default", () => {
    assert.equal(resolveEffectiveTpMode({
      requestedTpMode: undefined,
      legTpMode: "partial",
      strategyTpMode: undefined,
    }), "partial");
  });

  test("the per-leg resolved config is full for Fixed TP", () => {
    const source = resolveStrategyDefaults("MEAN_REVERSION");
    const base = { ...source, typeOverrides: Object.fromEntries(
      Object.entries(source.typeOverrides).map(([leg, settings]) => [leg, { ...settings, tpMode: "partial" }]),
    ) };
    const cfg = mergeBacktestCfg(base, { tpMode: "fixed" }, { makerFeeRate: 0.0002, fundingRate8h: 0 });
    for (const legName of ["Scalping", "Intraday", "Swing"]) {
      const leg = cfg.typeOverrides[legName];
      const typeConfig = {
        ...cfg,
        ...leg,
        tpMode: resolveEffectiveTpMode({
          requestedTpMode: "fixed",
          legTpMode: leg.tpMode,
          strategyTpMode: cfg.tpMode,
        }),
      };

      assert.equal(leg.tpMode, "partial", `${legName} strategy default remains partial`);
      assert.equal(typeConfig.tpMode, "full", `${legName} Fixed TP is execution mode`);
    }
  });
});

test("retired Foundry components cannot supply backtest leg settings", () => {
  for (const key of ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS"]) {
    assert.throws(() => resolveBacktestStrategyDefaults(key), /dihapus/);
  }
});
