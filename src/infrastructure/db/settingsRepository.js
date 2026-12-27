// ─────────────────────────────────────────────────────────────────────────────
// settingsRepository.js — user settings + strategy parameter presets.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");
const { safeParseJSON } = require("./dbUtils");

// ── User Settings ─────────────────────────────

async function getSetting(key, defaultValue = null) {
  const { rows } = await pool.query(`SELECT value FROM user_settings WHERE key = $1`, [key]);
  return rows[0] ? rows[0].value : defaultValue;
}

async function setSetting(key, value) {
  await pool.query(
    `INSERT INTO user_settings (key, value, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, String(value)]
  );
}

// ── Strategy presets ──────────────────────────

async function insertStrategyPreset({ userId, name, strategyKey, parameters }) {
  const { rows } = await pool.query(
    `INSERT INTO strategy_presets (user_id, name, strategy_key, parameters)
     VALUES ($1, $2, $3, $4) RETURNING id, name, strategy_key, parameters, created_at`,
    [userId, name, strategyKey.toUpperCase(), JSON.stringify(parameters)]
  );
  const row = rows[0];
  return {
    id: row.id,
    name: row.name,
    strategyKey: row.strategy_key,
    parameters: safeParseJSON(row.parameters),
    createdAt: row.created_at,
  };
}

async function getStrategyPresets(userId) {
  const { rows } = await pool.query(
    `SELECT id, name, strategy_key, parameters, created_at
     FROM strategy_presets WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId]
  );
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    strategyKey: r.strategy_key,
    parameters: safeParseJSON(r.parameters),
    createdAt: r.created_at,
  }));
}

async function deleteStrategyPreset({ userId, presetId }) {
  const { rowCount } = await pool.query(
    `DELETE FROM strategy_presets WHERE id = $1 AND user_id = $2`,
    [presetId, userId]
  );
  return rowCount > 0;
}

module.exports = {
  getSetting,
  setSetting,
  insertStrategyPreset,
  getStrategyPresets,
  deleteStrategyPreset,
};
