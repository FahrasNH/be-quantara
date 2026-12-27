// ─────────────────────────────────────────────────────────────────────────────
// pool.js — shared node-postgres Pool for raw engine queries.
// (Prisma is the ORM for user/billing/bot metadata; this pool persists trades,
// sessions, equity, logs and candle cache.)
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { Pool, types } = require("pg");

// int8 (BIGINT, OID 20) default-nya di-parse jadi string oleh pg untuk
// menghindari overflow. Timestamp candle (ms epoch) & COUNT(*) muat di
// JS safe integer, jadi paksa parseInt agar konsisten dgn perilaku SQLite.
types.setTypeParser(20, (v) => parseInt(v, 10));

// Pool RAW pg untuk query engine (trades/sessions/equity). Dibatasi eksplisit
// agar: (1) total koneksi (pool ini + PrismaClient bersama) tetap jauh di bawah
// max_connections Postgres saat banyak bot start serentak; (2) request TIDAK
// menggantung selamanya menunggu koneksi — bila pool penuh > timeout, query
// gagal cepat (caller menangani) alih-alih membuat server "seakan mati".
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Default 35: 27 multi-strategy coins can have ~100 tick loops; each tick needs
  // 2–4 queries. Old default 10 caused "timeout exceeded when trying to connect"
  // on position reconcile under staging load. Keep PG_POOL_MAX + PRISMA_CONNECTION_LIMIT
  // well under Postgres max_connections (prefer PgBouncer in front for prod).
  max: parseInt(process.env.PG_POOL_MAX, 10) || 35,
  connectionTimeoutMillis: 10000, // tunggu maks 10s ambil koneksi, lalu error
  idleTimeoutMillis: 30000,       // lepas koneksi idle setelah 30s
});

// Jangan biarkan error koneksi idle men-crash proses (mis. Postgres restart).
pool.on("error", (err) => {
  console.error("[pg pool] idle client error:", err.message);
});

module.exports = { pool };
