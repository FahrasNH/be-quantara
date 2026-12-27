// ─────────────────────────────────────────────────────────────────────────────
// logsRepository.js — bot log persistence/query.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");

// ── Logs ──────────────────────────────────────

/** Fire-and-forget best-effort — tidak boleh crash caller. */
async function insertLog({ sessionId, level, message }) {
  try {
    await pool.query(
      `INSERT INTO logs (session_id, level, message) VALUES ($1, $2, $3)`,
      [sessionId ?? null, level, message]
    );
  } catch (e) {
    console.warn(`[DB] insertLog gagal: ${e.message}`);
  }
}

async function getLogs(sessionId, limit = 200, userId = null) {
  // Cegah IDOR: log hanya untuk sesi milik userId (atau legacy NULL).
  const params = [sessionId];
  let ownership = "";
  if (userId) {
    params.push(userId);
    ownership = ` AND EXISTS (SELECT 1 FROM bot_sessions s
                   WHERE s.id = logs.session_id
                     AND s.user_id = $${params.length})`;
  }
  params.push(limit);
  const { rows } = await pool.query(
    `SELECT * FROM logs
     WHERE session_id = $1${ownership}
     ORDER BY timestamp DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

module.exports = { insertLog, getLogs };
