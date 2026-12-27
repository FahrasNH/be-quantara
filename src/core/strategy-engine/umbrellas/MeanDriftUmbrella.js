/**
 * MeanDriftUmbrella.js — MINT Tier umbrella strategy
 *
 * Umbrella key : MEAN_REVERSION (tier access bag — not a fusion mechanism)
 * Components   : MEAN_REVERSION (Mean Reversion) · SUPPLY_AND_DEMAND (Supply and Demand) · STATISTICAL_ARBITRAGE (Statistical Arbitrage)
 *
 * Sprint 10: race-to-confirm among independent racers.
 * ADX Trend Strength Filter (MD-SUB-01) remains an overlay inside MEAN_REVERSION — not a racer.
 *
 * Rollback: set `mdCombinationMode: "pipeline"` to run MEAN_REVERSION only (legacy layered).
 */

const RaceUmbrellaStrategy = require("../base/RaceUmbrellaStrategy");
const MeanReversionStrategy = require("../implementations/MeanReversionStrategy");
const { normalizeStrategyKey } = require("../../../config/strategyKeyNormalizer");
const { enrichMetaWithGradedScore } = require("../scoring/ComponentScoringEngine");
const SupplyDemandStrategy = require("../implementations/SupplyDemandStrategy");
const StatisticalArbitrageStrategy = require("../implementations/StatisticalArbitrageStrategy");

const RACER_PRIORITY = ["MEAN_REVERSION", "SUPPLY_AND_DEMAND", "STATISTICAL_ARBITRAGE"];
const RACER_LABELS = {
  MEAN_REVERSION: "Mean Reversion",
  SUPPLY_AND_DEMAND: "Supply and Demand",
  STATISTICAL_ARBITRAGE: "Statistical Arbitrage",
};

class MeanDriftUmbrella extends RaceUmbrellaStrategy {
  constructor() {
    super({
      name: "MEAN_REVERSION",
      label: "Mean Drift",
      description:
        "MINT umbrella (tier access): Mean Reversion, Supply and Demand, and Statistical Arbitrage race independently — highest confirmation wins.",
      version: "4.0.0",
      enabled: true,
      votingThreshold: 0.65,
    }, { racerPriority: RACER_PRIORITY, racerLabels: RACER_LABELS });

    this._mr = new MeanReversionStrategy();
    this._sd = new SupplyDemandStrategy();
    this._sa = new StatisticalArbitrageStrategy();

    this.addComponent("MEAN_REVERSION", this._mr);
    this.addComponent("SUPPLY_AND_DEMAND", this._sd);
    this.addComponent("STATISTICAL_ARBITRAGE", this._sa);
  }

  _racerMap() {
    return {
      MEAN_REVERSION: this._mr,
      SUPPLY_AND_DEMAND: this._sd,
      STATISTICAL_ARBITRAGE: this._sa,
    };
  }

  _resolveActiveRacers(config = {}) {
    const raw = config.mdActiveRacers || config.selectedComponents || config.activeStrategyComponents || null;
    if (!Array.isArray(raw) || raw.length === 0) {
      return new Set(RACER_PRIORITY);
    }
    const active = new Set();
    for (const c of raw) {
      const k = normalizeStrategyKey(String(c || "").toUpperCase());
      if (k === "MEAN_REVERSION") active.add("MEAN_REVERSION");
      else if (k === "SUPPLY_AND_DEMAND" || k === "SUPPLY_AND_DEMAND" || k === "SUPPLY_DEMAND") active.add("SUPPLY_AND_DEMAND");
      else if (k === "STATISTICAL_ARBITRAGE" || k === "STATISTICAL_ARBITRAGE" || k === "STAT_ARB") active.add("STATISTICAL_ARBITRAGE");
    }
    if (active.size === 0) return new Set(RACER_PRIORITY);
    return active;
  }


  /** Legacy: MEAN_REVERSION layered pipeline only. */
  _detectPipeline(indicators, lastIdx, config = {}) {
    const signal = this._mr.detectSignal(indicators, lastIdx, config);
    const meta = this._mr.getLastSignalMeta();
    this._lastRaceMeta = {
      mode: "pipeline",
      winningComponent: signal ? "MEAN_REVERSION" : null,
      strategyLabel: RACER_LABELS.MEAN_REVERSION,
      reason: signal ? (meta?.reason || "md_mr_pipeline") : "no_mr_signal",
      mrMeta: meta,
    };
    this._lastLayerMeta = this._lastRaceMeta;
    return signal;
  }

  detectSignal(indicators, lastIdx, config = {}) {
    const mode = String(config.mdCombinationMode || "race").toLowerCase();
    if (mode === "pipeline" || mode === "layering" || mode === "gate") {
      return this._detectPipeline(indicators, lastIdx, config);
    }
    return this._detectRace(indicators, lastIdx, config);
  }

  getLastSignalMeta() {
    const winnerKey = this._lastRaceMeta?.winningComponent;
    let baseMeta = null;
    if (winnerKey === "SUPPLY_AND_DEMAND" && typeof this._sd.getLastSignalMeta === "function") {
      baseMeta = this._sd.getLastSignalMeta();
    } else if (winnerKey === "STATISTICAL_ARBITRAGE" && typeof this._sa.getLastSignalMeta === "function") {
      baseMeta = this._sa.getLastSignalMeta();
    } else if (typeof this._mr.getLastSignalMeta === "function") {
      baseMeta = this._mr.getLastSignalMeta();
    }

    const label = this._lastRaceMeta?.strategyLabel
      || (winnerKey ? RACER_LABELS[winnerKey] : null);

    return enrichMetaWithGradedScore({
      ...(baseMeta || {}),
      component: winnerKey || baseMeta?.component || "MEAN_REVERSION",
      winningComponent: winnerKey || null,
      strategyLabel: label,
      mdRace: this._lastRaceMeta,
      mdLayers: this._lastLayerMeta,
      signalComponents: this._lastRaceMeta?.signalComponents || null,
      componentConfidence: this._lastRaceMeta?.winner?.confidence != null
        ? Math.round(this._lastRaceMeta.winner.confidence * 100)
        : baseMeta?.componentConfidence,
    }, winnerKey || baseMeta?.component || "MEAN_REVERSION");
  }


  calculateRiskConfig(entryPrice, atr, signal, component, opts) {
    const winner = this._lastRaceMeta?.winningComponent || component;
    if (winner === "SUPPLY_AND_DEMAND" && typeof this._sd.calculateRiskConfig === "function") {
      return this._sd.calculateRiskConfig(entryPrice, atr, signal, component, opts);
    }
    if (winner === "STATISTICAL_ARBITRAGE" && typeof this._sa.calculateRiskConfig === "function") {
      return this._sa.calculateRiskConfig(entryPrice, atr, signal, component, opts);
    }
    if (typeof this._mr.calculateRiskConfig === "function") {
      return this._mr.calculateRiskConfig(entryPrice, atr, signal, component, opts);
    }
    return this._mr.getRiskConfig();
  }
}

module.exports = MeanDriftUmbrella;
