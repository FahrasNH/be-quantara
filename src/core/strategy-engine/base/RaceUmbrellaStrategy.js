/**
 * RaceUmbrellaStrategy.js — shared race-to-confirm machinery for umbrella engines.
 *
 * All four tier umbrellas (AF / TS / MD / BS) pick a single winner among
 * independent racer components: highest confidence wins, ties break by the
 * umbrella's racer priority order. Each subclass supplies:
 *   - this._racerPriority — ordered list of canonical racer keys
 *   - this._racerLabels   — key → display label
 *   - this._racerMap()    — key → strategy instance
 *   - this._resolveActiveRacers(config) — which racers participate
 *
 * AF and TS keep their own bespoke evaluation loops (graded-score vs raw
 * confidence) but reuse `_pickRaceWinner`; MD and BS use the generic
 * `_runRacePool` + `_evalRacer` helpers directly.
 */

"use strict";

const UmbrellaStrategy = require("./UmbrellaStrategy");
const {
  enrichMetaWithGradedScore,
  gradedConfidenceFromMeta,
} = require("../scoring/ComponentScoringEngine");

class RaceUmbrellaStrategy extends UmbrellaStrategy {
  constructor(config = {}, { racerPriority = [], racerLabels = {} } = {}) {
    super(config);
    this._racerPriority = racerPriority;
    this._racerLabels = racerLabels;
    this._lastLayerMeta = null;
    this._lastRaceMeta = null;
  }

  /** Ordered racer keys (default of the umbrella). */
  get racerPriority() {
    return this._racerPriority;
  }

  /** key → display label */
  get racerLabels() {
    return this._racerLabels;
  }

  /** key → strategy instance; subclasses must override. */
  _racerMap() {
    throw new Error(`${this.config.name}._racerMap() not implemented`);
  }

  /**
   * Highest confidence wins; ties (within 1e-9) break by racer priority order.
   * Unknown keys sort after every known racer.
   */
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
        const cPri = this._racerPriority.indexOf(c.key);
        const bPri = this._racerPriority.indexOf(best.key);
        if (cPri >= 0 && (bPri < 0 || cPri < bPri)) best = c;
      }
    }
    return best;
  }

  /**
   * Evaluate one racer synchronously and normalize confidence to 0–1.
   * Graded-score meta wins over raw `meta.confidence`; a signal without meta
   * defaults to 0.65. Errors become a neutral evaluation (never throw).
   */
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

  /**
   * Run every active racer in priority order and pick the winner.
   * @returns {{ active: Set<string>, candidates: object[], evaluations: object, winner: object|null }}
   */
  _runRacePool(indicators, lastIdx, config = {}) {
    const active = this._resolveActiveRacers(config);
    const map = this._racerMap();
    const candidates = [];
    const evaluations = {};

    for (const key of this._racerPriority) {
      if (!active.has(key)) continue;
      const ev = this._evalRacer(key, map[key], indicators, lastIdx, config);
      evaluations[key] = ev;
      if (ev.signal === "LONG" || ev.signal === "SHORT") {
        candidates.push({
          key,
          label: this._racerLabels[key],
          signal: ev.signal,
          confidence: ev.confidence,
          reason: ev.reason,
        });
      }
    }

    const winner = this._pickRaceWinner(candidates);
    return { active, candidates, evaluations, winner };
  }

  /**
   * Per-racer signal summary recorded on `lastRaceMeta.signalComponents`:
   * a fired signal, "NEUTRAL" for an active racer that abstained, or
   * "DISABLED" for an inactive racer.
   */
  _signalComponentsFor(active, evaluations) {
    const out = {};
    for (const key of this._racerPriority) {
      out[key] = evaluations[key]?.signal || (active.has(key) ? "NEUTRAL" : "DISABLED");
    }
    return out;
  }

  /** Build the standard race result meta object for a pool run. */
  _buildRaceMeta({ active, candidates, evaluations, winner }) {
    if (!winner) {
      return {
        mode: "race",
        winner: null,
        candidates,
        evaluations,
        activeRacers: [...active],
        reason: "no_racer_confirmed",
      };
    }
    return {
      mode: "race",
      winner,
      candidates,
      evaluations,
      activeRacers: [...active],
      reason: `race_won_by_${winner.key}`,
      winningComponent: winner.key,
      strategyLabel: winner.label,
      signalComponents: this._signalComponentsFor(active, evaluations),
    };
  }

  /**
   * Standard race detection for umbrellas whose racers share `_evalRacer`
   * semantics (MD / BS). Stores `_lastRaceMeta` + `_lastLayerMeta` and returns
   * the winning signal or null.
   */
  _detectRace(indicators, lastIdx, config = {}) {
    const pool = this._runRacePool(indicators, lastIdx, config);
    this._lastRaceMeta = this._buildRaceMeta(pool);
    this._lastLayerMeta = this._lastRaceMeta;
    return pool.winner ? pool.winner.signal : null;
  }

  getLastLayerMeta() {
    return this._lastLayerMeta;
  }

  getLastRaceMeta() {
    return this._lastRaceMeta;
  }
}

module.exports = RaceUmbrellaStrategy;
