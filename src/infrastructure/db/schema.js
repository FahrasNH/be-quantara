// ─────────────────────────────────────────────────────────────────────────────
// schema.js — idempotent DDL executed by database.init() on boot.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

// ─────────────────────────────────────────────
// INISIALISASI TABEL (dipanggil eksplisit via init())
// ─────────────────────────────────────────────
const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS bot_sessions (
    id              SERIAL PRIMARY KEY,
    user_id         TEXT,
    exchange        TEXT    NOT NULL,
    symbol          TEXT    NOT NULL,
    mode            TEXT    NOT NULL DEFAULT 'dry_run',
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    stopped_at      TIMESTAMPTZ,
    initial_capital DOUBLE PRECISION DEFAULT 0,
    final_capital   DOUBLE PRECISION DEFAULT 0,
    total_trades    INTEGER DEFAULT 0,
    wins            INTEGER DEFAULT 0,
    losses          INTEGER DEFAULT 0,
    config          TEXT
  );

  -- Tambah user_id jika belum ada (idempotent untuk DB yang sudah exist)
  DO $$ BEGIN
    ALTER TABLE bot_sessions ADD COLUMN user_id TEXT;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  CREATE INDEX IF NOT EXISTS idx_bot_sessions_user_id ON bot_sessions(user_id);

  CREATE TABLE IF NOT EXISTS trades (
    id           SERIAL PRIMARY KEY,
    -- SET NULL (bukan CASCADE) agar trade tidak ikut terhapus jika session dihapus.
    -- Trade adalah data finansial permanen — session hanya metadata grouping.
    session_id   INTEGER REFERENCES bot_sessions(id) ON DELETE SET NULL,
    exchange     TEXT    NOT NULL,
    symbol       TEXT    NOT NULL,
    side         TEXT    NOT NULL,
    entry_price  DOUBLE PRECISION NOT NULL,
    exit_price   DOUBLE PRECISION,
    sl           DOUBLE PRECISION,
    tp           DOUBLE PRECISION,
    size         DOUBLE PRECISION,
    pnl          DOUBLE PRECISION,
    pnl_pct      DOUBLE PRECISION,
    reason       TEXT,
    open_time    TIMESTAMPTZ NOT NULL,
    close_time   TIMESTAMPTZ,
    atr          DOUBLE PRECISION,
    dry_run      INTEGER DEFAULT 1,
    order_id     TEXT,
    indicators   TEXT
  );

  -- Ubah ON DELETE CASCADE → SET NULL untuk table trades yang sudah exist
  DO $$ BEGIN
    ALTER TABLE trades DROP CONSTRAINT IF EXISTS trades_session_id_fkey;
    ALTER TABLE trades ADD CONSTRAINT trades_session_id_fkey
      FOREIGN KEY (session_id) REFERENCES bot_sessions(id) ON DELETE SET NULL;
  EXCEPTION WHEN others THEN NULL; END $$;

  -- Biaya trading (idempotent). Kolom pnl tetap GROSS (selisih harga x size).
  -- Net PnL riil = pnl - fee - funding. Default 0 agar baris lama (fee tak
  -- diketahui) net = gross -- hanya trade baru yang akurat. Lihat closeTrade().
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN fee DOUBLE PRECISION DEFAULT 0;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN funding DOUBLE PRECISION DEFAULT 0;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  -- BUG-001: nama strategi di-denormalisasi langsung di trade record (saat OPEN).
  -- Sebelumnya strategi hanya tersimpan di blob JSON indicators dan kerap NULL
  -- untuk trade dry-run/partial sehingga tampil "(belum tercatat)" di export.
  -- Kolom eksplisit ini jadi sumber kebenaran tunggal untuk export & analitik.
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN strategy_name TEXT;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  -- BUG-003: status trade — 'open' | 'closed' | 'cancelled'. Trade zero-fill
  -- (exit == entry, pnl == 0) ditandai 'cancelled' agar tidak dihitung sebagai
  -- loss di win-rate. Default 'open'; di-set saat close.
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN status TEXT DEFAULT 'open';
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  -- BUG-001/004: tandai trade partial-exit secara eksplisit (kolom is_partial
  -- sudah dibaca getTradesExport tapi belum pernah ditulis).
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN is_partial INTEGER DEFAULT 0;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  -- Sprint 16 / ML Data Readiness Phase 1 — queryable ML fields + context JSON
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN winning_component TEXT;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN signal_delay_ms INTEGER DEFAULT 0;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN pair_tier TEXT DEFAULT 'LIQUID';
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN entry_context JSONB;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;
  DO $$ BEGIN
    ALTER TABLE trades ADD COLUMN exit_context JSONB;
  EXCEPTION WHEN duplicate_column THEN NULL; END $$;

  CREATE TABLE IF NOT EXISTS equity_snapshots (
    id             SERIAL PRIMARY KEY,
    session_id     INTEGER REFERENCES bot_sessions(id) ON DELETE CASCADE,
    timestamp      TIMESTAMPTZ NOT NULL DEFAULT now(),
    capital        DOUBLE PRECISION NOT NULL,
    price          DOUBLE PRECISION,
    open_positions INTEGER DEFAULT 0
  );

  -- SSOT archive OHLC: re-used across all backtest runs, universal (not per-user).
  CREATE TABLE IF NOT EXISTS candle_cache (
    exchange   TEXT   NOT NULL,
    symbol     TEXT   NOT NULL,
    "interval" TEXT   NOT NULL,
    timestamp  BIGINT NOT NULL,
    open       DOUBLE PRECISION,
    high       DOUBLE PRECISION,
    low        DOUBLE PRECISION,
    close      DOUBLE PRECISION,
    volume     DOUBLE PRECISION,
    cached_at  BIGINT NOT NULL DEFAULT extract(epoch from now())::bigint,
    PRIMARY KEY (exchange, symbol, "interval", timestamp)
  );

  CREATE TABLE IF NOT EXISTS logs (
    id         SERIAL PRIMARY KEY,
    session_id INTEGER REFERENCES bot_sessions(id) ON DELETE CASCADE,
    timestamp  TIMESTAMPTZ NOT NULL DEFAULT now(),
    level      TEXT NOT NULL,
    message    TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS idx_trades_session   ON trades(session_id);
  CREATE INDEX IF NOT EXISTS idx_trades_symbol    ON trades(symbol, open_time DESC);
  CREATE INDEX IF NOT EXISTS idx_trades_close     ON trades(session_id, close_time);
  CREATE INDEX IF NOT EXISTS idx_equity_session   ON equity_snapshots(session_id, timestamp);
  CREATE INDEX IF NOT EXISTS idx_logs_session     ON logs(session_id);
  CREATE INDEX IF NOT EXISTS idx_candle_lookup    ON candle_cache(exchange, symbol, "interval", timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_candle_cache_at  ON candle_cache(cached_at);
`;

/**
 * Buat tabel + index, lalu jalankan startup repair untuk sinkronkan stats sesi
 * dengan trade records aktual. Harus dipanggil & di-await sebelum server.listen.
 */
const BACKTEST_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS strategy_presets (
    id            SERIAL PRIMARY KEY,
    user_id       TEXT NOT NULL,
    name          TEXT NOT NULL,
    strategy_key  TEXT NOT NULL,
    parameters    TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS idx_preset_user ON strategy_presets(user_id, created_at DESC);
`;

module.exports = { SCHEMA_SQL, BACKTEST_MIGRATION_SQL };
