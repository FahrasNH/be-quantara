"use strict";

const { describe, test } = require("node:test");
const assert = require("node:assert/strict");
const { normalizeSmcParams } = require("../src/core/strategy-engine/af/smcParamCompat");

describe("smcParamCompat", () => {
  test("copies sac* → smc* when smc absent", () => {
    const out = normalizeSmcParams({
      sacMinConfidenceA: 55,
      sacUseSequenceEngine: false,
      typeOverrides: {
        Swing: { sacSwingV3Gate: true, sacSwingMinRvol: 1.5 },
      },
    });
    assert.equal(out.smcMinConfidenceA, 55);
    assert.equal(out.smcUseSequenceEngine, false);
    assert.equal(out.typeOverrides.Swing.smcSwingV3Gate, true);
    assert.equal(out.typeOverrides.Swing.smcSwingMinRvol, 1.5);
    assert.equal(out.sacMinConfidenceA, 55);
  });

  test("smc* wins over sac* on conflict", () => {
    const out = normalizeSmcParams({
      sacMinConfidenceA: 40,
      smcMinConfidenceA: 70,
    });
    assert.equal(out.smcMinConfidenceA, 70);
  });

});
