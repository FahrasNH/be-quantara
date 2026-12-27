// ─────────────────────────────────────────────────────────────────────────────
// sessionsRepository.js — bot_sessions lifecycle + queries.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");
const { safeStringifyConfig, safeParseJSON } = require("./dbUtils");


async function openSession({ exchange, symbol, mode, initialCapital, config, userId }) {
  const resolvedMode = mode || (config?.dryRun ? "dry_run" : "live");
  const initCap      = initialCapital ?? 0;
  const configJson   = safeStringifyConfig(config);

  // Reuse sesi aktif (stopped_at IS NULL) untuk user+symbol+mode yang sama.
  // Ini mencegah sesi duplikat setiap kali bot di-start ulang.
  if (userId) {
    const { rows: existing } = await pool.query(
      `SELECT id FROM bot_sessions
       WHERE user_id = $1 AND symbol = $2 AND mode = $3 AND stopped_at IS NULL
       ORDER BY started_at DESC LIMIT 1`,
      [userId, symbol, resolvedMode]
    );
    if (existing.length > 0) {
      // Update config terbaru agar tidak stale, tapi jangan ubah initial_capital
      await pool.query(
        `UPDATE bot_sessions SET config = $2 WHERE id = $1`,
        [existing[0].id, configJson]
      );
      return existing[0].id;
    }
  }

  // Tidak ada sesi aktif → buat baru
  // final_capital diseed = initial_capital agar tidak tampil "Modal Akhir $0"
  const { rows } = await pool.query(
    `INSERT INTO bot_sessions (user_id, exchange, symbol, mode, initial_capital, final_capital, config)
     VALUES ($1, $2, $3, $4, $5, $5, $6) RETURNING id`,
    [
      userId ?? null,
      exchange,
      symbol,
      resolvedMode,
      initCap,
      configJson,
    ]
  );
  return rows[0].id;
}

/**
 * Cari sesi terakhir yang masih terbuka (stopped_at IS NULL) untuk resume
 * @returns {Promise<object|null>} session row atau null
 */
async function getLastOpenSession(exchange, symbol) {
  const { rows } = await pool.query(
    `SELECT * FROM bot_sessions
     WHERE exchange = $1 AND symbol = $2 AND stopped_at IS NULL
     ORDER BY started_at DESC LIMIT 1`,
    [exchange, symbol]
  );
  return rows[0] ? parseSession(rows[0]) : null;
}

async function closeSession(sessionId, { finalCapital, totalTrades, wins, losses }) {
  await pool.query(
    `UPDATE bot_sessions
     SET stopped_at = now(), final_capital = $2, total_trades = $3, wins = $4, losses = $5
     WHERE id = $1`,
    [sessionId, finalCapital ?? 0, totalTrades ?? 0, wins ?? 0, losses ?? 0]
  );
}

/**
 * Update stats sesi tanpa menutupnya (stopped_at tetap NULL).
 * Fire-and-forget: dipanggil dari konteks sync, jadi tangani error internal.
 */
async function updateSessionStats(sessionId, { finalCapital, totalTrades, wins, losses }) {
  try {
    await pool.query(
      `UPDATE bot_sessions
       SET final_capital = $2, total_trades = $3, wins = $4, losses = $5
       WHERE id = $1`,
      [sessionId, finalCapital ?? 0, totalTrades ?? 0, wins ?? 0, losses ?? 0]
    );
  } catch (e) {
    console.warn(`[DB] updateSessionStats gagal: ${e.message}`);
  }
}

/**
 * Hitung ulang stats sesi dari trade records aktual di DB.
 * Fire-and-forget best-effort — tidak boleh crash caller.
 */
async function recalcSessionStats(sessionId) {
  if (!sessionId) return;
  try {
    const { rows: sRows } = await pool.query(`SELECT * FROM bot_sessions WHERE id = $1`, [sessionId]);
    const session = sRows[0];
    if (!session) return;
    const { rows: trades } = await pool.query(
      `SELECT pnl, fee, funding FROM trades
       WHERE session_id = $1 AND close_time IS NOT NULL AND pnl IS NOT NULL
         AND status IS DISTINCT FROM 'cancelled'`,
      [sessionId]
    );
    const wins     = trades.filter((t) => t.pnl > 0).length;
    const losses   = trades.filter((t) => t.pnl <= 0).length;
    const total    = trades.length;
    // final_capital pakai NET (pnl - fee - funding) agar cocok dengan balance riil
    const totalNet = trades.reduce((s, t) => s + ((t.pnl || 0) - (t.fee || 0) - (t.funding || 0)), 0);
    const finalCap = (session.initial_capital || 0) + totalNet;
    await pool.query(
      `UPDATE bot_sessions SET final_capital = $2, total_trades = $3, wins = $4, losses = $5 WHERE id = $1`,
      [sessionId, finalCap, total, wins, losses]
    );
  } catch (e) {
    console.warn(`[DB] recalcSessionStats gagal: ${e.message}`);
  }
}

const SESSIONS_BASE = `
  SELECT
    s.*,
    COALESCE(t.actual_pnl,    0) AS actual_pnl,
    COALESCE(t.actual_fee,    0) AS actual_fee,
    COALESCE(t.actual_net,    0) AS actual_net,
    COALESCE(t.actual_wins,   0) AS actual_wins,
    COALESCE(t.actual_losses, 0) AS actual_losses,
    COALESCE(t.actual_total,  0) AS actual_total
  FROM bot_sessions s
  LEFT JOIN (
    SELECT
      session_id,
      SUM(pnl)                                   AS actual_pnl,
      SUM(COALESCE(fee,0) + COALESCE(funding,0)) AS actual_fee,
      SUM(pnl - COALESCE(fee,0) - COALESCE(funding,0)) AS actual_net,
      SUM(CASE WHEN pnl > 0  THEN 1 ELSE 0 END)  AS actual_wins,
      SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END)  AS actual_losses,
      COUNT(*)                                   AS actual_total
    FROM trades
    WHERE close_time IS NOT NULL AND pnl IS NOT NULL
      AND status IS DISTINCT FROM 'cancelled'
    GROUP BY session_id
  ) t ON t.session_id = s.id`;

/**
 * @param {number}      limit  — max session yang dikembalikan (default 20)
 * @param {string|null} symbol — filter per simbol (null = semua)
 */
async function getSessions(limit = 20, symbol = null, userId = null) {
  // FIX IDOR: isolasi strict per user — hanya sesi milik userId.
  // Sesi legacy (user_id IS NULL) tidak lagi di-expose ke semua user.
  const conditions = [];
  const params     = [];

  if (userId) {
    params.push(userId);
    conditions.push(`s.user_id = $${params.length}`);
  }
  if (symbol) {
    params.push(symbol.toUpperCase());
    conditions.push(`s.symbol = $${params.length}`);
  }

  const WHERE = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  params.push(limit);

  const { rows } = await pool.query(
    `${SESSIONS_BASE} ${WHERE} ORDER BY s.started_at DESC LIMIT $${params.length}`,
    params
  );
  return rows.map(parseSession);
}

async function getSession(id, userId = null) {
  // FIX IDOR: isolasi strict — hanya sesi milik userId.
  const params = [id];
  let ownership = "";
  if (userId) {
    params.push(userId);
    ownership = ` AND user_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT * FROM bot_sessions WHERE id = $1${ownership}`,
    params
  );
  return rows[0] ? parseSession(rows[0]) : null;
}

function parseSession(row) {
  return { ...row, config: safeParseJSON(row.config) };
}

module.exports = {
  openSession,
  getLastOpenSession,
  closeSession,
  updateSessionStats,
  recalcSessionStats,
  getSessions,
  getSession,
};
