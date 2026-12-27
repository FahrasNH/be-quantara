// ─────────────────────────────────────────────────────────────────────────────
// candleCacheRepository.js — candle_cache L2 shared OHLCV cache.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");

// ── Candle cache ──────────────────────────────

const DB_BACKTEST_KLINES_TTL = Number(process.env.BACKTEST_KLINES_DB_TTL_SEC) || 86_400;

/** Fire-and-forget best-effort — batch upsert via UNNEST (no long-held client). */
async function cacheCandles(exchange, symbol, interval, candles) {
  if (!candles || candles.length === 0) return;
  const BATCH = 200;
  try {
    for (let i = 0; i < candles.length; i += BATCH) {
      const slice = candles.slice(i, i + BATCH);
      const timestamps = slice.map((c) => c.timestamp);
      const opens = slice.map((c) => c.open);
      const highs = slice.map((c) => c.high);
      const lows = slice.map((c) => c.low);
      const closes = slice.map((c) => c.close);
      const volumes = slice.map((c) => c.volume ?? 0);
      await pool.query(
        `INSERT INTO candle_cache
           (exchange, symbol, "interval", timestamp, open, high, low, close, volume, cached_at)
         SELECT $1, $2, $3, t, o, h, l, c, v, extract(epoch from now())::bigint
         FROM UNNEST($4::bigint[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[])
           AS u(t, o, h, l, c, v)
         ON CONFLICT (exchange, symbol, "interval", timestamp)
         DO UPDATE SET
           open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low,
           close = EXCLUDED.close, volume = EXCLUDED.volume, cached_at = EXCLUDED.cached_at`,
        [exchange, symbol, interval, timestamps, opens, highs, lows, closes, volumes]
      );
    }
  } catch (e) {
    const msg = String(e?.message || e);
    // Offline CLI / laptop without Postgres — expected; do not spam the console.
    if (/ECONNREFUSED|ENOTFOUND|ECONNRESET|EAI_AGAIN|connect.*refused/i.test(msg)) {
      return;
    }
    console.warn(`[DB] cacheCandles gagal: ${msg}`);
  }
}

async function getCachedCandles(exchange, symbol, interval, maxAgeSeconds = 900) {
  const { rows } = await pool.query(
    `SELECT * FROM candle_cache
     WHERE exchange = $1 AND symbol = $2 AND "interval" = $3
       AND cached_at > extract(epoch from now())::bigint - $4
     ORDER BY timestamp ASC`,
    [exchange, symbol, interval, maxAgeSeconds]
  );
  if (rows.length === 0) return null;
  return rows.map((r) => ({
    timestamp: r.timestamp,
    date:      new Date(r.timestamp).toISOString(),
    open:      r.open,
    high:      r.high,
    low:       r.low,
    close:     r.close,
    volume:    r.volume,
  }));
}

/** Candle historis dalam rentang timestamp (Phase 2 backtest). */
async function getCachedCandlesInRange(exchange, symbol, interval, startTs, endTs, maxAgeSeconds = DB_BACKTEST_KLINES_TTL) {
  const ttl = maxAgeSeconds ?? 86_400;
  const { rows } = await pool.query(
    `SELECT * FROM candle_cache
     WHERE exchange = $1 AND symbol = $2 AND "interval" = $3
       AND timestamp >= $4 AND timestamp <= $5
       AND cached_at > extract(epoch from now())::bigint - $6
     ORDER BY timestamp ASC`,
    [exchange, symbol, interval, startTs, endTs, ttl]
  );
  if (rows.length === 0) return null;
  return rows.map((r) => ({
    timestamp: r.timestamp,
    date:      new Date(r.timestamp).toISOString(),
    open:      r.open,
    high:      r.high,
    low:       r.low,
    close:     r.close,
    volume:    r.volume,
  }));
}

/**
 * Backtest candle_cache read — closed historical bars skip TTL (immutable pool).
 * Recent frontier bars still respect cached_at so open candles can refresh.
 */
async function getCachedCandlesInRangeForBacktest(exchange, symbol, interval, startTs, endTs, frontierTs, maxAgeSeconds = DB_BACKTEST_KLINES_TTL) {
  const ttl = maxAgeSeconds ?? 86_400;
  const frontier = Number.isFinite(frontierTs) ? frontierTs : endTs;
  const { rows } = await pool.query(
    `SELECT * FROM candle_cache
     WHERE exchange = $1 AND symbol = $2 AND "interval" = $3
       AND timestamp >= $4 AND timestamp <= $5
       AND (timestamp < $6 OR cached_at > extract(epoch from now())::bigint - $7)
     ORDER BY timestamp ASC`,
    [exchange, symbol, interval, startTs, endTs, frontier, ttl]
  );
  if (rows.length === 0) return null;
  return rows.map((r) => ({
    timestamp: r.timestamp,
    date:      new Date(r.timestamp).toISOString(),
    open:      r.open,
    high:      r.high,
    low:       r.low,
    close:     r.close,
    volume:    r.volume,
  }));
}

async function clearOldCache() {
  await pool.query(
    `DELETE FROM candle_cache WHERE cached_at < extract(epoch from now())::bigint - 86400`
  );
}

module.exports = {
  cacheCandles,
  getCachedCandles,
  getCachedCandlesInRange,
  getCachedCandlesInRangeForBacktest,
  clearOldCache,
};
