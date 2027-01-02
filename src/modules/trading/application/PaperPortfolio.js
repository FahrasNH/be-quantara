"use strict";

const { strategyRegistry } = require("../../../core/strategy-engine");
const { M5 } = require("../../../core/strategy-engine/ts/trendSurge");
const { HOUR, DAY } = require("../../../core/strategy-engine/ts/breakoutStorm");
const { loadPortfolioCandles } = require("../services/portfolioCandles");
const portfolioStore = require("../../../infrastructure/db/paperPortfolioStore");
const meanDriftR3 = require("../../../core/strategy-engine/ts/meanDriftR3");

const LEGACY_MEAN_DRIFT_PROFILE = meanDriftR3.PROFILE.id;

const legacyMeanDrift = {
  runPortfolio(inputs, options = {}) {
    const result = meanDriftR3.simulateMeanDriftR3(inputs, {
      ...options,
      paper: true,
      allowEntry: false,
      enableFees: true,
      enableSlippage: true,
    });
    return result;
  },
};

function positionOf(order, key) {
  const long = (order.sign ?? order.side) > 0;
  const size = order.q ?? order.qty;
  const entry = order.legs
    ? order.legs.reduce((amount, leg) => amount + leg.qty * leg.price, 0) / size
    : order.entry;
  return {
    strategyKey: key, side: long ? "LONG" : "SHORT", openTime: order.entryTime,
    entry, size, sl: order.stop, tp: order.target ?? null, atr: order.atr ?? null,
    leg: order.leg ?? "Swing", instrument: long ? "spot" : "linear_perpetual",
    sizeUnit: order.sizeUnit || (order.marginModel === "coin_m" ? "USD" : "base"),
    marginUnit: order.marginUnit || (order.marginModel === "coin_m" ? "BTC" : "USDT"),
    marginModel: order.marginModel || "linear",
  };
}

function closedTrade(trade, key) {
  return {
    ...positionOf(trade, key), closeTime: trade.closedAt, exitPrice: trade.exit,
    reason: trade.why ?? trade.reason, fee: trade.fees ?? trade.fee,
    // The simulator reports signed funding flows; the DB stores funding costs.
    funding: -(trade.fund ?? trade.funding ?? 0), pnl: trade.gross, net: trade.pnl,
  };
}

/** Only closed bars enter the same portfolio simulators used by backtest. */
class PaperPortfolio {
  constructor(engine, { store = portfolioStore, load = loadPortfolioCandles } = {}) {
    this.engine = engine;
    this.store = store;
    this.load = load;
    this.strategy = strategyRegistry.get(engine.config.strategyKey);
    this.profileId = engine.config.profileId || this.strategy?.config?.profileId || null;
    this.step = engine.config.strategyKey === "TREND_SURGE" ? M5 : HOUR;
  }

  async start(now = Date.now()) {
    const { config, state } = this.engine;
    if (config.dryRun !== true || config.symbol !== "BTCUSDT" || !this.strategy?.config.dryRunOnly) {
      throw new Error("Portofolio hanya tersedia untuk dry-run BTCUSDT.");
    }
    if (!Number.isFinite(config.capital) || config.capital <= 0) throw new Error("Modal dry-run tidak valid.");
    this.controller = new AbortController();
    this.firstBar = Math.ceil(now / this.step) * this.step;
    const prior = await this.store.load(config);
    const priorProfileId = prior?.profileId
      || (prior?.book?.signalState?.fourHourGroup ? LEGACY_MEAN_DRIFT_PROFILE : null);
    if (prior?.position && priorProfileId && priorProfileId !== this.profileId
        && priorProfileId !== LEGACY_MEAN_DRIFT_PROFILE) {
      throw new Error("Posisi portofolio dry-run berasal dari profil yang tidak dikenal. Selesaikan posisi sebelum mengganti profil.");
    }
    // The form remains USD-friendly, but Coin-M simulators keep their ledger in
    // BTC. A live ticker is not guaranteed in dry-run, so use the same explicit
    // reference-price fallback as BotEngine; the first real candle still drives
    // all subsequent PnL calculations.
    const ledgerCapital = config.marginModel === "coin_m"
      ? Number(config.capital) / Number(config.referencePrice || 100_000)
      : config.capital;
    this.ledgerCapital = ledgerCapital;
    state.startCapital = state.capital = ledgerCapital;
    state.pendingOrder = null;
    if (prior && !prior.reset) this.restore(prior);
    this.nextBar = prior?.position || prior?.book?.pending ? prior.cursor : this.firstBar;
    return [config.strategyLabel + " · " + config.profileId + " · BTCUSDT · DRY RUN"];
  }

  restore(snapshot) {
    const { state, config } = this.engine;
    const expectedMarginModel = config.marginModel || "linear";
    const snapshotMarginModel = snapshot.marginModel || "linear";
    if (snapshotMarginModel !== expectedMarginModel) {
      if (snapshot.position || snapshot.book?.pending) {
        throw new Error("Posisi dry-run berasal dari margin model berbeda. Selesaikan posisi sebelum mengganti ke Coin-M.");
      }
      return;
    }
    if (snapshot.exchange !== config.exchange || snapshot.capital !== config.capital) {
      if (snapshot.position || snapshot.book?.pending) {
        throw new Error("Selesaikan posisi atau order dry-run sebelum mengganti exchange atau modal.");
      }
      return;
    }
    state.capital = snapshot.balance;
    state.lastPrice = snapshot.price;
    state.openPositions = snapshot.position ? [{ ...snapshot.position, dbId: snapshot.tradeId }] : [];
    state.pendingOrder = snapshot.book.pending ?? null;
  }

  async tick(now = Date.now()) {
    const { config, state, sessionId } = this.engine;
    const signal = this.controller.signal;
    const through = Math.floor(now / this.step) * this.step;
    if (signal.aborted || through <= this.nextBar) return;
    if (config.dryRun !== true || !state.running || !sessionId) throw new Error("Sesi dry-run tidak aktif.");

    const prior = await this.store.load(config);
    const sameBook = prior && !prior.reset && prior.exchange === config.exchange
      && prior.capital === config.capital
      && (!prior.marginModel || prior.marginModel === (config.marginModel || "linear"));
    const book = sameBook ? prior.book : null;
    const priorProfileId = prior?.profileId
      || (prior?.book?.signalState?.fourHourGroup ? LEGACY_MEAN_DRIFT_PROFILE : this.profileId);
    const legacyPosition = Boolean(prior?.position && priorProfileId === LEGACY_MEAN_DRIFT_PROFILE
      && priorProfileId !== this.profileId);
    const strategy = legacyPosition ? legacyMeanDrift : this.strategy;
    const resume = legacyPosition ? book : (priorProfileId !== this.profileId ? null : book);
    const runCapital = prior && Number.isFinite(Number(prior.balance))
      ? Number(prior.balance)
      : this.ledgerCapital;
    const from = Math.max(this.nextBar, prior?.cursor ?? 0);
    if (through <= from) return;

    // On restart, monitor old holdings through downtime without inventing
    // new entries. Bound recovery work to one UTC day per tick.
    const recovering = from < this.firstBar;
    const until = recovering ? Math.min(through, from + DAY, this.firstBar)
      : Math.min(through, from + this.step);
    const inputs = await this.load(config, from, until, book, signal);
    if (signal.aborted) return;
    const run = allowEntry => strategy.runPortfolio(inputs, {
      from, until, capital: runCapital, paper: true, resume,
      allowEntry: legacyPosition ? false : allowEntry,
      marginModel: config.marginModel || "linear",
    });
    let result = run(!recovering && !config.legacyMonitorOnly);
    const newOrder = result.trades.find(t => t.entryTime >= from)
      || (result.open?.entryTime >= from && result.open);
    if (newOrder && !prior?.position) {
      const { side } = positionOf(newOrder, config.strategyKey);
      const group = this.engine.groupCoordinator ?? config.groupCoordinator;
      const permit = await group?.canEnter(config.strategyKey, side);
      const account = await this.engine._checkAccountOpenCap();
      if (permit?.allowed === false || !account.allowed) {
        this.engine._log("info", permit?.reason || account.reason);
        result = run(false);
      }
    }
    if (signal.aborted || !state.running) return;

    const persist = async result => {
      const position = result.open ? positionOf(result.open, config.strategyKey) : null;
      const bars = inputs.bars || (position?.side === "SHORT" ? inputs.perpHours : inputs.spotHours);
      const snapshot = {
        cursor: until, book: result.checkpoint, position, price: bars.at(-1).close,
        balance: result.balance, exchange: config.exchange, capital: config.capital,
        profileId: legacyPosition ? LEGACY_MEAN_DRIFT_PROFILE : this.profileId,
        marginModel: config.marginModel || "linear",
        marginUnit: config.marginUnit || "USDT",
        quantityUnit: config.quantityUnit || "base",
      };
      const trades = result.trades.map(t => closedTrade(t, config.strategyKey));
      const saved = await this.store.save(config, sessionId, prior, snapshot, trades);
      return { saved, trades, position };
    };
    let committed = await persist(result);
    if (!committed.saved) {
      // A concurrent engine took the last slot. Advance time without
      // replaying the rejected entry on the next tick.
      if (signal.aborted || !state.running) return;
      committed = await persist(run(false));
    }
    const { saved, trades, position } = committed;
    this.nextBar = until;
    this.restore(saved);
    for (const trade of trades) {
      state.trades.push(trade);
      this.engine._log("trade", config.strategyLabel + " · " + trade.reason + " · PnL " + trade.net.toFixed(2));
    }
    if (position && saved.tradeId !== prior?.tradeId) {
      this.engine._log("trade", config.strategyLabel + " · " + position.side + " · " + position.entry);
    }
    state.lastSignal = position?.side ?? null;
    state.errors = 0;
    this.engine._capTrades();
    this.engine.emit("status", this.engine.getState());
  }
}

module.exports = { PaperPortfolio, closedTrade };
