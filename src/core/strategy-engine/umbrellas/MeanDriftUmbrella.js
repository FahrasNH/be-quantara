/**
 * MeanDriftUmbrella.js — VAULT Tier umbrella strategy
 *
 * Umbrella key : MEAN_REVERSION (tier access bag — not a fusion mechanism)
 * The portfolio path is the fixed Mean Drift R5 simulator shared by backtest
 * and paper mode. The older candle-signal interface remains for diagnostics.
 */

const UmbrellaStrategy = require("../base/UmbrellaStrategy");
const MeanReversionStrategy = require("../implementations/MeanReversionStrategy");
const {
  enrichMetaWithGradedScore,
  gradedConfidenceFromMeta,
} = require("../scoring/ComponentScoringEngine");
const meanDriftR5 = require("../ts/meanDriftR5");

const RACER_PRIORITY = ["MEAN_REVERSION"];
const RACER_LABELS = {
  MEAN_REVERSION: "Mean Reversion",
};

class MeanDriftUmbrella extends UmbrellaStrategy {
  constructor() {
    super({
      name: "MEAN_REVERSION",
      label: "Mean Drift",
      description: "MD-EMA30-1D-R5 · daily ATR-normalized momentum with hourly stops; backtest and BTCUSDT dry-run only.",
      version: "R5",
      enabled: true,
      dryRunOnly: true,
      portfolio: true,
      profileId: meanDriftR5.PROFILE.id,
      votingThreshold: 0.65,
    });

    this._mr = new MeanReversionStrategy();

    this.addComponent("MEAN_REVERSION", this._mr);

    this._lastLayerMeta = null;
    this._lastRaceMeta = null;
  }

  runPortfolio(inputs, options = {}) {
    return meanDriftR5.simulateMeanDriftR5({
      spotHours: inputs.spotHours || [],
      perpHours: inputs.perpHours || [],
      funding: inputs.funding || [],
    }, {
      from: options.from,
      until: options.until,
      capital: options.capital,
      resume: options.resume,
      paper: options.paper === true,
      allowEntry: options.allowEntry !== false,
      marginModel: options.marginModel || "linear",
      enableFees: true,
      enableSlippage: true,
    });
  }

  _resolveActiveRacers(config = {}) {
    void config;
    return new Set(RACER_PRIORITY);
  }

  _pickRaceWinner(candidates) {
    if (!candidates.length) return null;
    let best = candidates[0];
    for (let i = 1; i < candidates.length; i++) {
      const c = candidates[i];
      if (c.confidence > best.confidence + 1e-9) {
        best = c;
        continue;
      }
      if (Math.abs(c.confidence - best.confidence) <= 1e-9) {
        const cPri = RACER_PRIORITY.indexOf(c.key);
        const bPri = RACER_PRIORITY.indexOf(best.key);
        if (cPri >= 0 && (bPri < 0 || cPri < bPri)) best = c;
      }
    }
    return best;
  }

  _evalRacer(key, strategy, indicators, lastIdx, config) {
    let signal = null;
    let confidence = 0;
    let reason = `${key.toLowerCase()}_no_signal`;
    try {
      signal = strategy.detectSignal(indicators, lastIdx, config);
      const rawMeta = typeof strategy.getLastSignalMeta === "function"
        ? strategy.getLastSignalMeta()
        : null;
      const meta = rawMeta
        ? enrichMetaWithGradedScore(
          { ...rawMeta, winningComponent: key, signal },
          key,
        )
        : null;
      confidence = gradedConfidenceFromMeta(meta, key)
        || (meta?.confidence ?? (signal ? 0.65 : 0));
      if (confidence > 1) confidence = confidence / 100;
      reason = signal ? (meta?.reason || `${key.toLowerCase()}_trigger`) : reason;
    } catch (err) {
      reason = `${key.toLowerCase()}_error:${err.message}`;
    }
    return { signal, confidence, reason };
  }

  _detectRace(indicators, lastIdx, config = {}) {
    const active = this._resolveActiveRacers(config);
    const candidates = [];
    const evaluations = {};
    const map = { MEAN_REVERSION: this._mr };

    for (const key of RACER_PRIORITY) {
      if (!active.has(key)) continue;
      const ev = this._evalRacer(key, map[key], indicators, lastIdx, config);
      evaluations[key] = ev;
      if (ev.signal === "LONG" || ev.signal === "SHORT") {
        candidates.push({
          key,
          label: RACER_LABELS[key],
          signal: ev.signal,
          confidence: ev.confidence,
          reason: ev.reason,
        });
      }
    }

    const winner = this._pickRaceWinner(candidates);
    if (!winner) {
      this._lastRaceMeta = {
        mode: "race",
        winner: null,
        candidates,
        evaluations,
        activeRacers: [...active],
        reason: "no_racer_confirmed",
      };
      this._lastLayerMeta = this._lastRaceMeta;
      return null;
    }

    this._lastRaceMeta = {
      mode: "race",
      winner,
      candidates,
      evaluations,
      activeRacers: [...active],
      reason: `race_won_by_${winner.key}`,
      winningComponent: winner.key,
      strategyLabel: winner.label,
      signalComponents: { MEAN_REVERSION: evaluations.MEAN_REVERSION?.signal || "NEUTRAL" },
    };
    this._lastLayerMeta = this._lastRaceMeta;
    return winner.signal;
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
    const baseMeta = typeof this._mr.getLastSignalMeta === "function" ? this._mr.getLastSignalMeta() : null;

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

  getLastLayerMeta() {
    return this._lastLayerMeta;
  }

  getLastRaceMeta() {
    return this._lastRaceMeta;
  }

  calculateRiskConfig(entryPrice, atr, signal, component, opts) {
    const winner = this._lastRaceMeta?.winningComponent || component;
    if (typeof this._mr.calculateRiskConfig === "function") {
      return this._mr.calculateRiskConfig(entryPrice, atr, signal, component, opts);
    }
    return this._mr.getRiskConfig();
  }
}

module.exports = MeanDriftUmbrella;
