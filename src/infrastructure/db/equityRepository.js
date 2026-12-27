// ─────────────────────────────────────────────────────────────────────────────
// equityRepository.js — equity_snapshots writes/reads.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");

// ── Equity ────────────────────────────────────

/** Fire-and-forget best-effort — tidak boleh crash caller. */
async function snapshotEquity({ sessionId, capital, price, openPositions }) {
  try {
    await pool.query(
      `INSERT INTO equity_snapshots (session_id, capital, price, open_positions)
       VALUES ($1, $2, $3, $4)`,
      [sessionId, capital, price ?? null, openPositions ?? 0]
    );
  } catch (e) {
    console.warn(`[DB] snapshotEquity gagal: ${e.message}`);
  }
}

async function getEquity(sessionId, userId = null) {
  // Cegah IDOR: equity curve hanya untuk sesi milik userId (atau legacy NULL).
  const params = [sessionId];
  let ownership = "";
  if (userId) {
    params.push(userId);
    ownership = ` AND EXISTS (SELECT 1 FROM bot_sessions s
                   WHERE s.id = es.session_id
                     AND s.user_id = $${params.length})`;
  }
  const { rows } = await pool.query(
    `SELECT es.timestamp, es.capital, es.price, es.open_positions
     FROM equity_snapshots es
     WHERE es.session_id = $1${ownership}
     ORDER BY es.timestamp ASC`,
    params
  );
  return rows;
}

/**
 * Semua equity snapshot dari SEMUA sesi, diurutkan waktu (kurva akumulatif).
 * Opsional filter by mode ("live" | "dry_run").
 */
async function getAllEquity(mode = "live", userId = null) {
  const params      = [];
  const conditions  = [];
  if (mode)   { params.push(mode);   conditions.push(`bs.mode = $${params.length}`); }
  // Cegah IDOR: hanya sesi milik userId (atau legacy NULL) — sebelumnya bocor semua user.
  if (userId) { params.push(userId); conditions.push(`(bs.user_id = $${params.length} OR bs.user_id IS NULL)`); }
  const WHERE = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT es.timestamp, es.capital, es.price, es.open_positions, bs.symbol, bs.mode
     FROM equity_snapshots es
     JOIN bot_sessions bs ON bs.id = es.session_id
     ${WHERE}
     ORDER BY es.timestamp ASC`,
    params
  );
  return rows;
}

module.exports = { snapshotEquity, getEquity, getAllEquity };
