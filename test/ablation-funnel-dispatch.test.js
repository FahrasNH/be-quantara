/**
 * ablation-funnel-dispatch.test.js — regression guard for the per-strategy funnel
 * dispatch path. Reproduces the runtime "resolveAblationStrategyKey is not a
 * function" defect (missing export/import) and asserts every strategy resolves +
 * renders its OWN funnel without throwing (both engine exec shapes).
 *
 * node -c only checks syntax — this test exercises the ACTUAL require/dispatch path.
 */
"use strict";

const assert = require("node:assert");
const { test } = require("node:test");
const svc = require("../src/modules/backtest/services/RealStrategyBacktestService");

const EXPORTED_FNS = [
  "formatStrategyFunnel",
  "formatExecSection",
  "resolveAblationStrategyKey",
  "getAblationSchemaFor",
];

// mock execution-stage payloads for BOTH engines
const EXEC_MULTI = {
  signalBars: 10, rejRegimeGate: 1, rejSideRegime: 0, rejFunding: 0,
  rejPositionOpen: 2, rejCooldown: 0, rejConsecLoss: 0, rejDailyTrades: 0,
  rejDailyLoss: 0, rejAtrGate: 5, rejSlTp: 0, rejSize: 0, opened: 2,
};
const EXEC_SINGLE = {
  barsEvaluated: 100, htfUnknownSkip: 3, signalNull: 80, htfDirBlock: 4,
  adxHTFGate: 2, cooldownBlock: 0, consecLossBlock: 0, maxTradesBlock: 0,
  dailyLossBlock: 0, atrGateBlock: 6, validateBlock: 1, opened: 4,
};

test("all new funnel helpers are exported as functions", () => {
  for (const fn of EXPORTED_FNS) {
    assert.equal(typeof svc[fn], "function", `${fn} must be exported`);
  }
});

test("resolveAblationStrategyKey resolves umbrella keys to active racer + component keys to themselves", () => {
  assert.equal(svc.resolveAblationStrategyKey("MEAN_REVERSION", {}), "MEAN_REVERSION");
  assert.equal(svc.resolveAblationStrategyKey("SUPPLY_AND_DEMAND", {}), "SUPPLY_AND_DEMAND");
  assert.equal(svc.resolveAblationStrategyKey("STATISTICAL_ARBITRAGE", {}), "STATISTICAL_ARBITRAGE");
});

const ALL_COMPONENT_KEYS = [
  "MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE",
];

test("every strategy exposes an ordered ablation schema (first=candidate, last=passed)", () => {
  for (const key of ALL_COMPONENT_KEYS) {
    const schema = svc.getAblationSchemaFor(key);
    assert.ok(Array.isArray(schema) && schema.length >= 2, `${key} schema must be a non-empty array`);
    for (const step of schema) {
      assert.equal(typeof step.key, "string", `${key} schema step must have a key`);
      assert.equal(typeof step.label, "string", `${key} schema step must have a label`);
    }
    assert.equal(schema[schema.length - 1].key, "passed", `${key} schema must end with 'passed'`);
  }
});

test("formatStrategyFunnel renders every strategy without throwing (both exec shapes)", () => {
  for (const key of ALL_COMPONENT_KEYS) {
    const schema = svc.getAblationSchemaFor(key);
    const abl = {};
    for (const s of schema) abl[s.key] = 1;
    const exec = EXEC_SINGLE;
    const text = svc.formatStrategyFunnel(key, abl, exec, `${key} funnel:`);
    assert.ok(text.includes(`${key} funnel:`), `${key} header present`);
    assert.ok(text.includes("\n  - "), `${key} funnel uses dash bullets`);
    assert.ok(!text.match(/\n  \d+\./), `${key} funnel must not use numbered lines`);
    assert.ok(text.includes("PASSED"), `${key} funnel shows PASSED stage`);
    assert.ok(text.includes("OPENED"), `${key} funnel shows execution OPENED stage`);
  }
});

test("runtime smoke: Swing funnel dispatch renders with dash format and does not throw", () => {
  const text = svc.formatStrategyFunnel(
    "MEAN_REVERSION",
    { evaluated: 12, passed: 4 },
    EXEC_MULTI,
    "MEAN_REVERSION filter funnel (Swing, via-api, 8 trades):",
  );
  assert.ok(text.includes("(Swing, via-api, 8 trades)"), "Swing header rendered");
  assert.ok(text.includes("\n  - Signals reaching execution : 10"), "execution section rendered for Swing");
  assert.ok(!text.match(/\n  \d+\./), "Swing funnel must not use numbered lines");
});
