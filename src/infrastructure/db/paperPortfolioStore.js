"use strict";

const db = require("./database");

function identity({ userId, botId, strategyKey }) {
  if (!userId || !botId || !strategyKey) throw new Error("Identitas portofolio dry-run tidak lengkap.");
  return [userId, botId, strategyKey];
}

async function load(config) {
  const { rows } = await db._pool.query(
    `SELECT p.next_bar, p.snapshot, t.id AS open_id
     FROM paper_portfolios p
     LEFT JOIN trades t ON t.id = (p.snapshot->>'tradeId')::int AND t.dry_run = 1 AND t.close_time IS NULL
     WHERE p.user_id = $1 AND p.bot_id = $2 AND p.strategy_key = $3`, identity(config));
  if (!rows[0]) return null;
  const { next_bar, snapshot, open_id } = rows[0];
  // An explicit force-close outside this runner supersedes the checkpoint.
  if (snapshot.tradeId && !open_id) return { cursor: Number(next_bar), reset: true };
  return { ...snapshot, cursor: Number(next_bar) };
}

async function recordPosition(client, config, sessionId, position, tradeId) {
  const { exchange, strategyKey, profileId, symbol, userId } = config;
  const { entry, side, sl, tp, size, openTime, instrument, leg, atr } = position;
  const indicators = {
    strategy: strategyKey, winningComponent: strategyKey, profileId, instrument, tradeType: leg,
    marginModel: position.marginModel, marginUnit: position.marginUnit,
    sizeUnit: position.sizeUnit, pnlCurrency: position.pnlCurrency,
  };
  if (tradeId) {
    // A confirmed R3-A probe increases the same holding at a weighted price.
    const { rowCount } = await client.query(
      `UPDATE trades t SET entry_price = $1, size = $2, sl = $3, tp = $4
       FROM bot_sessions s WHERE t.id = $5 AND t.session_id = s.id AND s.user_id = $6
       AND t.strategy_name = $7 AND t.dry_run = 1 AND t.close_time IS NULL`,
      [entry, size, sl, tp, tradeId, userId, strategyKey]);
    if (!rowCount) throw new Error("Posisi dry-run sudah berubah.");
    return tradeId;
  }
  return db.insertTrade({
    sessionId, exchange, symbol, side, entryPrice: entry, sl, tp, size, openTime, atr,
    dryRun: true, orderId: "paper-" + strategyKey + "-" + openTime,
    indicators, strategyName: strategyKey, winningComponent: strategyKey, entryContext: indicators,
  }, client);
}

// Save the trades and next candle as one unit. A crash may retry a candle,
// but cannot leave an entry without its checkpoint or settle it twice.
async function save(config, sessionId, previous, snapshot, trades) {
  if (config.dryRun !== true || !sessionId) throw new Error("Sesi dry-run tidak valid.");
  const keys = identity(config);
  const client = await db._pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["paper:" + config.userId]);
    const { rows } = await client.query(
      "SELECT next_bar FROM paper_portfolios WHERE user_id = $1 AND bot_id = $2 AND strategy_key = $3 FOR UPDATE",
      keys);
    const cursor = rows.length ? Number(rows[0].next_bar) : null;
    if (cursor !== (previous?.cursor ?? null)) throw new Error("Checkpoint dry-run sudah berubah.");
    // Count again under the user lock. Two engines can both pass the
    // coordinator before either has published its first open position.
    if (!previous?.tradeId && (trades.length || snapshot.position)) {
      const { rows: [open] } = await client.query(
        `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE t.symbol = $2) AS same_symbol
         FROM trades t JOIN bot_sessions s ON s.id = t.session_id
         WHERE s.user_id = $1 AND t.dry_run = 1 AND t.close_time IS NULL`,
        [config.userId, config.symbol]);
      const cap = Number(config.maxAccountOpenPositions);
      if (Number(open.same_symbol) || (cap > 0 && Number(open.total) >= cap)) {
        await client.query("ROLLBACK");
        return null;
      }
    }
    let id = previous?.tradeId || null;
    for (const trade of trades) {
      id = await recordPosition(client, config, sessionId, trade, id);
      const { applied } = await db.closeTrade(id, trade, client);
      if (!applied) throw new Error("Posisi dry-run sudah ditutup.");
      id = null;
    }
    if (snapshot.position) {
      id = await recordPosition(client, config, sessionId, snapshot.position, id);
    } else if (id) {
      throw new Error("Posisi dry-run hilang tanpa transaksi penutupan.");
    }
    const stored = { ...snapshot, tradeId: id };
    await client.query(
      `INSERT INTO paper_portfolios(user_id, bot_id, strategy_key, next_bar, snapshot)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (user_id, bot_id, strategy_key) DO UPDATE
       SET next_bar = EXCLUDED.next_bar, snapshot = EXCLUDED.snapshot`,
      [...keys, snapshot.cursor, JSON.stringify(stored)]);
    await client.query("COMMIT");
    return stored;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { load, save };
