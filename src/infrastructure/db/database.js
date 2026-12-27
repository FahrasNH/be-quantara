// ─────────────────────────────────────────────────────────────────────────────
// database.js — Quantara PostgreSQL gateway (raw node-postgres).
//
// Public facade kept for backwards compatibility: domain repositories live in
// siblings (sessionsRepository, tradesRepository, equityRepository,
// candleCacheRepository, logsRepository, settingsRepository); DDL in schema.js;
// shared Pool in pool.js. Panggil await db.init() sebelum server.listen.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");
const { SCHEMA_SQL, BACKTEST_MIGRATION_SQL } = require("./schema");
const sessions = require("./sessionsRepository");
const trades = require("./tradesRepository");
const equity = require("./equityRepository");
const candles = require("./candleCacheRepository");
const logs = require("./logsRepository");
const settings = require("./settingsRepository");
const { formatDuration } = require("./dbUtils");

async function init() {
  await pool.query(SCHEMA_SQL);
  await pool.query(BACKTEST_MIGRATION_SQL);

  // Startup repair: perbaiki bug cross-session (trade buka di sesi A, tutup di B)
  try {
    const { rows: allSessions } = await pool.query(
      `SELECT id, initial_capital, wins, losses, total_trades FROM bot_sessions`
    );
    for (const s of allSessions) {
      const { rows } = await pool.query(
        `SELECT pnl FROM trades
         WHERE session_id = $1 AND close_time IS NOT NULL AND pnl IS NOT NULL
           AND status IS DISTINCT FROM 'cancelled'`,
        [s.id]
      );
      if (rows.length === 0) {
        // Belum ada trade yang close (mis. hanya posisi terbuka). Pastikan
        // final_capital = initial_capital agar tidak tampil "Modal Akhir $0".
        const init = s.initial_capital || 0;
        if ((s.final_capital || 0) !== init) {
          await pool.query(
            `UPDATE bot_sessions SET final_capital = $2 WHERE id = $1`,
            [s.id, init]
          );
        }
        continue;
      }
      const wins     = rows.filter((r) => r.pnl > 0).length;
      const losses   = rows.filter((r) => r.pnl <= 0).length;
      const totalPnL = rows.reduce((sum, r) => sum + r.pnl, 0);
      const finalCap = (s.initial_capital || 0) + totalPnL;
      const mismatch = s.wins !== wins || s.losses !== losses || s.total_trades !== rows.length;
      if (mismatch) {
        await pool.query(
          `UPDATE bot_sessions SET wins=$2, losses=$3, total_trades=$4, final_capital=$5 WHERE id=$1`,
          [s.id, wins, losses, rows.length, finalCap]
        );
        console.log(`[DB repair] Sesi #${s.id}: wins ${s.wins}→${wins}, losses ${s.losses}→${losses}, total ${s.total_trades}→${rows.length}, finalCap $${finalCap.toFixed(2)}`);
      }
    }
  } catch (e) {
    console.warn(`[DB repair] Gagal: ${e.message}`);
  }

  // Best-effort: normalize legacy/abbrev strategy_name + prefer winningComponent.
  try {
    await trades.backfillTradeStrategyNames({ limit: 10000 });
  } catch (e) {
    console.warn(`[DB] backfillTradeStrategyNames: ${e.message}`);
  }
}

// ─────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────

function getDbPath() { return process.env.DATABASE_URL || "postgres"; }

async function close() {
  await pool.end();
}

module.exports = {
  // lifecycle
  init,
  close,
  // sessions
  getLastOpenSession: sessions.getLastOpenSession,
  openSession: sessions.openSession,
  closeSession: sessions.closeSession,
  updateSessionStats: sessions.updateSessionStats,
  getSessions: sessions.getSessions,
  getSession: sessions.getSession,
  // trades
  insertTrade: trades.insertTrade,
  closeTrade: trades.closeTrade,
  getTrades: trades.getTrades,
  getTradeStats: trades.getTradeStats,
  getAdminTrades: trades.getAdminTrades,
  getAdminTradeStats: trades.getAdminTradeStats,
  getAdminTradeSymbols: trades.getAdminTradeSymbols,
  backfillTradeStrategyNames: trades.backfillTradeStrategyNames,
  backfillMlReadinessFields: trades.backfillMlReadinessFields,
  getAdminStrategyStats: trades.getAdminStrategyStats,
  getAdminStrategyPnlHistory: trades.getAdminStrategyPnlHistory,
  getAdminTradesExport: trades.getAdminTradesExport,
  getAllUsersTradeStats: trades.getAllUsersTradeStats,
  getUserTradeStats: trades.getUserTradeStats,
  getTodayRiskStats: trades.getTodayRiskStats,
  getOpenTrades: trades.getOpenTrades,
  getOpenTradesBySymbol: trades.getOpenTradesBySymbol,
  getOpenTradesByUser: trades.getOpenTradesByUser,
  countOpenTradesByUser: trades.countOpenTradesByUser,
  getBotsStats: trades.getBotsStats,
  getClosedPnlByUser: trades.getClosedPnlByUser,
  getOpenPositionsForGate: trades.getOpenPositionsForGate,
  getInsights: trades.getInsights,
  getTradesExport: trades.getTradesExport,
  mapExportRow: trades.mapExportRow,
  formatDuration,
  recalcSessionStats: sessions.recalcSessionStats,
  // equity
  snapshotEquity: equity.snapshotEquity,
  getEquity: equity.getEquity,
  getAllEquity: equity.getAllEquity,
  // candles
  cacheCandles: candles.cacheCandles,
  getCachedCandles: candles.getCachedCandles,
  getCachedCandlesInRange: candles.getCachedCandlesInRange,
  getCachedCandlesInRangeForBacktest: candles.getCachedCandlesInRangeForBacktest,
  clearOldCache: candles.clearOldCache,
  // logs
  insertLog: logs.insertLog,
  getLogs: logs.getLogs,
  // user settings
  getSetting: settings.getSetting,
  setSetting: settings.setSetting,
  // strategy presets
  insertStrategyPreset: settings.insertStrategyPreset,
  getStrategyPresets: settings.getStrategyPresets,
  deleteStrategyPreset: settings.deleteStrategyPreset,
  // meta
  getDbPath,
  _pool: pool,
};
