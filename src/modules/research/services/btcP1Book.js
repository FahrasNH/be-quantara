"use strict";

const {
  P1, INTRADAY, M15, COSTS, USD_PER_CONTRACT, planP1,
  contractsForBalance, riskBtcPerContract, grossBtc, settlePerContract, shadowDecision,
} = require("../../../core/strategy-engine/ts/btcP1");
const { DAY } = require("./btcP1Signals");

const M5 = 300000;
const FUNDING_PERIOD = 8 * 3600000;

// A single position per account. Run the same tape again for each policy so a
// rejected trade can actually release a slot and change later sizing.
function replayBook({ bars, signals, from, until, initialBtc, swing = P1, costs = COSTS.base,
  scores = new Map(), simulateFilter = false, labelOnly = false,
  contractUsd = USD_PER_CONTRACT, planSignal = null }) {
  if (!Number.isFinite(initialBtc) || initialBtc <= 0 || !Number.isFinite(from) || !Number.isFinite(until) || from >= until) {
    throw new RangeError("Invalid account or replay period");
  }
  if (!Number.isFinite(contractUsd) || contractUsd <= 0) {
    throw new RangeError("Contract denomination must be positive");
  }
  if (planSignal != null && typeof planSignal !== "function") {
    throw new TypeError("planSignal must be a function");
  }
  const planner = planSignal || ((signal, profile, actualEntry) => planP1(signal, profile, actualEntry));
  const orders = [], trades = [], daily = [];
  const consumed = new Set();
  let cash = initialBtc, equity = cash, high = cash, maxDD = 0;
  let dailyPeak = cash, underwater = 0, longest = 0;
  let pending = null, position = null, pauseUntil = 0, day = null;
  let fills = 0, losses = 0, lost = 0, cursor = 0, priorMark = null;
  const blocked = () => fills >= 4 || losses >= 3 || lost >= 0.06;

  function mark(value) {
    if (!Number.isFinite(value) || value <= 0) throw new Error("Account exhausted or invalid mark");
    equity = value;
    high = Math.max(high, value);
    maxDD = Math.max(maxDD, 1 - value / high);
  }
  function dayClose() {
    dailyPeak = Math.max(dailyPeak, equity);
    underwater = equity < dailyPeak ? underwater + 1 : 0;
    longest = Math.max(longest, underwater);
    daily.push({ date: new Date(day * DAY).toISOString().slice(0, 10), equityBtc: equity });
  }
  function cancel(state) {
    if (pending) pending.order.state = state;
    pending = null;
  }
  function fill(ticket, timestamp) {
    cancel("CANCELLED");
    ticket.order.state = "FILLED";
    fills++;
    position = { ...ticket, entryTime: timestamp, fundingBtc: 0 };
    const fee = ticket.plan.limit ? costs.maker : costs.taker;
    mark(cash - ticket.quantity * contractUsd * fee / ticket.plan.entry);
  }
  function submit(signal, bar) {
    if (signal.breakoutKey) {
      if (consumed.has(signal.breakoutKey)) return;
      if (!position) consumed.add(signal.breakoutKey);
    }
    if (signal.unavailable) return;
    const proposed = planner(signal, swing, undefined, bar);
    if (!proposed) return;
    const plan = { ...proposed, riskBtc: riskBtcPerContract(proposed, contractUsd) };
    const prediction = scores.get(signal.decision);
    const score = shadowDecision(plan, prediction?.pWin, costs, contractUsd);
    const order = { ...signal, ...plan, ...score, contractUsd, trainSize: prediction?.trainSize ?? 0 };
    orders.push(order);
    if (position || signal.decision < pauseUntil || blocked()) {
      order.state = position ? "OCCUPIED" : "RISK_PAUSE";
      return;
    }
    if (bar.timestamp !== signal.decision) {
      order.state = "DATA_GAP";
      return;
    }
    if (simulateFilter && score.wouldSkip) {
      order.state = "SHADOW_SKIP";
      return;
    }
    // Only execution, never scoring, may use the next opening price.
    const executionPlan = !plan.limit && (costs.swingSlip || planSignal)
      ? planner(signal, swing, bar.open * (1 + plan.sign * costs.swingSlip), bar) : plan;
    if (!executionPlan) throw new Error("Invalid execution levels");
    const actual = { ...executionPlan, riskBtc: riskBtcPerContract(executionPlan, contractUsd) };
    const riskBtc = riskBtcPerContract(actual, contractUsd);
    const quantity = labelOnly
      ? cash * actual.riskFraction / riskBtc
      : contractsForBalance(cash, actual, contractUsd);
    if (!quantity) { order.state = "BELOW_MINIMUM"; return; }
    const ticket = { plan: actual, order, quantity };
    if (!plan.limit) {
      fill(ticket, bar.timestamp);
    } else {
      cancel("REPLACED");
      order.state = "PENDING";
      pending = { ...ticket, expires: signal.decision + INTRADAY.ttl * M15 };
    }
  }
  function processPosition(bar) {
    const { plan, order, quantity, entryTime, fundingBtc } = position;
    const long = plan.sign > 0;
    const stopped = long ? bar.low <= plan.stop : bar.high >= plan.stop;
    const canTake = !plan.limit || Math.floor(bar.timestamp / M15) > Math.floor(entryTime / M15);
    const targetHit = canTake && (long ? bar.high >= plan.target : bar.low <= plan.target);
    const timeExpired = Number.isFinite(plan.maxHoldMs) && plan.maxHoldMs > 0 &&
      bar.timestamp + M5 - entryTime >= plan.maxHoldMs;
    if (!stopped && !targetHit && !timeExpired) {
      const entryFee = contractUsd * (plan.limit ? costs.maker : costs.taker) / plan.entry;
      mark(cash + quantity * (grossBtc(plan, bar.close, contractUsd) - entryFee) - fundingBtc);
      return;
    }
    const reason = stopped ? "SL" : targetHit ? "TP" : "TIME";
    const gap = stopped && costs === COSTS.stress && entryTime < bar.timestamp &&
      plan.sign * (bar.open - plan.stop) < 0;
    const quote = stopped ? (gap ? bar.open : plan.stop) : targetHit ? plan.target : bar.close;
    const settlement = settlePerContract(plan, quote, reason, costs, contractUsd);
    const pnlBtc = quantity * settlement.net - fundingBtc;
    const risk = riskBtcPerContract(plan, contractUsd) * quantity;
    if (pnlBtc < 0) {
      losses++;
      lost += -pnlBtc / cash;
      pauseUntil = bar.timestamp + 2 * M5;
    } else losses = 0;
    cash += pnlBtc;
    mark(cash);
    trades.push({
      decision: order.decision, leg: plan.leg, side: plan.side, profileId: plan.profileId,
      entryTime, closedAt: bar.timestamp + M5, entry: plan.entry, stop: plan.stop, target: plan.target,
      exit: settlement.price, reason, quantity, grossBtc: quantity * settlement.gross,
      feesBtc: quantity * settlement.fee, fundingBtc, pnlBtc, riskBtc: risk,
      realizedR: pnlBtc / risk, balanceBtc: cash, wouldSkip: order.wouldSkip,
      pWin: order.pWin, evR: order.evR,
    });
    position = null;
  }

  while (cursor < signals.length && signals[cursor].decision < from) cursor++;
  for (const bar of bars) {
    const now = bar.timestamp;
    if (now < from) continue;
    if (now + M5 > until) break;
    const today = Math.floor(now / DAY);
    if (day !== today) {
      if (day != null) dayClose();
      day = today;
      fills = losses = lost = 0;
    }
    if (position && costs.funding8h && priorMark) {
      const n = Math.floor(now / FUNDING_PERIOD) - Math.floor(priorMark.timestamp / FUNDING_PERIOD);
      position.fundingBtc += n * costs.funding8h * position.quantity * contractUsd / priorMark.close;
    }
    if (pending && now >= pending.expires) cancel("EXPIRED");
    while (cursor < signals.length && signals[cursor].decision <= now) submit(signals[cursor++], bar);
    if (pending && !position && !blocked()) {
      const { sign, entry } = pending.plan;
      const limit = entry * (1 - sign * costs.penetration);
      if (sign > 0 ? bar.low <= limit : bar.high >= limit) fill(pending, now);
    }
    if (position) processPosition(bar);
    priorMark = bar;
  }
  if (day === null) throw new Error("No closed bars in the requested period");
  dayClose();
  cancel("UNRESOLVED");
  const gains = trades.reduce((sum, t) => sum + Math.max(t.pnlBtc, 0), 0);
  const loss = trades.reduce((sum, t) => sum - Math.min(t.pnlBtc, 0), 0);
  const summary = {
    initialBtc, contractUsd, balanceBtc: cash, equityBtc: equity, returnBtc: equity / initialBtc - 1, maxDD,
    longestUnderwaterDays: longest, n: trades.length, wins: trades.filter(t => t.pnlBtc > 0).length,
    profitFactor: loss ? gains / loss : null,
    meanR: trades.length ? trades.reduce((s, t) => s + t.realizedR, 0) / trades.length : null,
    openPositions: position ? 1 : 0,
  };
  return { summary, orders, trades, daily, open: position };
}

module.exports = { replayBook, M5 };
