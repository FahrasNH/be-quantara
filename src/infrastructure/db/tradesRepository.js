// ─────────────────────────────────────────────────────────────────────────────
// tradesRepository.js — trade persistence, admin/export queries, risk stats.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { pool } = require("./pool");
const { safeParseJSON, formatDuration } = require("./dbUtils");

async function insertTrade({ sessionId, exchange, symbol, side, entryPrice, sl, tp, size, openTime, atr, dryRun, orderId, indicators, strategyName, isPartial, winningComponent, signalDelayMs, pairTier, entryContext }) {
  // Prefer winning-racer / firedByStrategy over umbrella engine keys.
  const { resolvePersistedStrategyKey } = require("#modules/analytics/domain/tradeAttribution.js");
  const resolvedStrategy = resolvePersistedStrategyKey({
    strategyName,
    indicators,
  });

  if (!resolvedStrategy) {
    console.warn('[DB] insertTrade: strategyName null — trade akan masuk sebagai Untracked', { sessionId, symbol, side });
  }

  const resolvedWinner = winningComponent
    ?? (indicators && typeof indicators === "object" ? indicators.winningComponent : null)
    ?? resolvedStrategy;
  const resolvedPairTier = pairTier ?? "LIQUID";
  const resolvedSignalDelay = Number.isFinite(signalDelayMs) ? Math.max(0, Math.round(signalDelayMs)) : 0;
  const entryCtxJson = entryContext != null ? JSON.stringify(entryContext) : null;

  const { rows } = await pool.query(
    `INSERT INTO trades
       (session_id, exchange, symbol, side, entry_price, sl, tp, size, open_time, atr, dry_run, order_id, indicators, strategy_name, status, is_partial,
        winning_component, signal_delay_ms, pair_tier, entry_context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'open', $15, $16, $17, $18, $19::jsonb)
     RETURNING id`,
    [
      sessionId,
      exchange,
      symbol,
      side,
      entryPrice,
      sl ?? null,
      tp ?? null,
      size ?? null,
      openTime ? new Date(openTime).toISOString() : new Date().toISOString(),
      atr ?? null,
      dryRun ? 1 : 0,
      orderId ?? null,
      indicators ? JSON.stringify(indicators) : null,
      resolvedStrategy,
      isPartial ? 1 : 0,
      resolvedWinner,
      resolvedSignalDelay,
      resolvedPairTier,
      entryCtxJson,
    ]
  );
  return rows[0].id;
}

/**
 * Backfill `trades.strategy_name` from indicators.winningComponent / firedByStrategy
 * and normalize legacy Gen1 / abbrev values → Gen2 canonical keys.
 * Best-effort; rows without attribution metadata can only normalize to the
 * umbrella engine (SMART_MONEY_CONCEPTS / TREND_FOLLOWING / …) — per-racer identity is accepted as lost.
 * @returns {{ scanned: number, updated: number }}
 */
async function backfillTradeStrategyNames({ limit = 5000 } = {}) {
  const { resolvePersistedStrategyKey } = require("#modules/analytics/domain/tradeAttribution.js");
  const { rows } = await pool.query(
    `SELECT id, strategy_name, indicators
       FROM trades
      ORDER BY id DESC
      LIMIT $1`,
    [limit]
  );

  let updated = 0;
  for (const row of rows) {
    let ind = null;
    if (row.indicators) {
      try {
        ind = typeof row.indicators === "string" ? JSON.parse(row.indicators) : row.indicators;
      } catch { ind = null; }
    }
    const next = resolvePersistedStrategyKey({
      strategyName: row.strategy_name,
      indicators: ind,
    });
    if (!next || next === row.strategy_name) continue;
    await pool.query(`UPDATE trades SET strategy_name = $1 WHERE id = $2`, [next, row.id]);
    updated += 1;
  }
  if (updated > 0) {
    console.log(`[DB] backfillTradeStrategyNames: updated ${updated}/${rows.length} trades`);
  }
  return { scanned: rows.length, updated };
}

/**
 * Backfill ML readiness fields for recent trades (Sprint 16 / Phase 1).
 * Sets pair_tier from symbol heuristics and signal_delay_ms=0 where unknown.
 * @returns {{ scanned: number, updated: number }}
 */
async function backfillMlReadinessFields({ days = 30 } = {}) {
  const { rows } = await pool.query(
    `SELECT id, symbol, pair_tier, signal_delay_ms, winning_component, strategy_name, indicators
       FROM trades
      WHERE open_time > NOW() - ($1 || ' days')::interval
      ORDER BY id DESC`,
    [String(days)]
  );

  let updated = 0;
  for (const row of rows) {
    const needsPairTier = !row.pair_tier;
    const needsSignalDelay = row.signal_delay_ms == null;
    const needsWinner = !row.winning_component;

    if (!needsPairTier && !needsSignalDelay && !needsWinner) continue;

    let ind = null;
    if (row.indicators) {
      try {
        ind = typeof row.indicators === "string" ? JSON.parse(row.indicators) : row.indicators;
      } catch { ind = null; }
    }

    const pairTier = row.pair_tier || "LIQUID";
    const signalDelayMs = row.signal_delay_ms ?? 0;
    const winningComponent = row.winning_component
      ?? ind?.winningComponent
      ?? row.strategy_name
      ?? null;

    await pool.query(
      `UPDATE trades
          SET pair_tier = $2,
              signal_delay_ms = $3,
              winning_component = COALESCE(winning_component, $4)
        WHERE id = $1`,
      [row.id, pairTier, signalDelayMs, winningComponent]
    );
    updated += 1;
  }

  if (updated > 0) {
    console.log(`[DB] backfillMlReadinessFields: updated ${updated}/${rows.length} trades (last ${days}d)`);
  }
  return { scanned: rows.length, updated };
}

/** Distinct symbols present in the trades store (admin / backtest validation). */
async function getAdminTradeSymbols() {
  const { rows } = await pool.query(
    `SELECT DISTINCT symbol FROM trades WHERE symbol IS NOT NULL ORDER BY symbol ASC`
  );
  return rows.map((r) => r.symbol);
}

async function closeTrade(tradeId, { exitPrice, pnl, pnlPct, fee, funding, reason, closeTime, exitContext }) {
  const feeVal     = fee ?? 0;
  const fundingVal = funding ?? 0;
  const pnlGross   = pnl ?? 0;
  const pnlNet     = pnlGross - feeVal - fundingVal;
  const exitCtxJson = exitContext != null ? JSON.stringify(exitContext) : null;

  // Ambil entry_price + size untuk: (a) BUG-002 menghitung pnl_pct dari notional,
  // (b) BUG-003 mendeteksi zero-fill (exit == entry & pnl gross == 0).
  const { rows: trows } = await pool.query(
    `SELECT entry_price, size FROM trades WHERE id = $1`,
    [tradeId]
  );
  const trade    = trows[0] || {};
  const notional = (trade.entry_price || 0) * (trade.size || 0);

  // BUG-002: pnl_pct = (pnlNet / notional) * 100. Sebelumnya beberapa caller
  // mengirim (exitPrice - entry)/entry (perubahan harga) → offset sistematis
  // sebesar fee. Hitung ulang dari net & notional agar konsisten lintas-caller.
  let resolvedPct = pnlPct ?? null;
  if (notional > 0) {
    resolvedPct = parseFloat(((pnlNet / notional) * 100).toFixed(4));
  }

  // BUG-003: zero-fill ghost trade — exit == entry dan pnl gross == 0 → bukan
  // loss riil, melainkan fill kosong (mis. restart bot / double-close). Tandai
  // 'cancelled' agar dikecualikan dari win-rate.
  const isZeroFill =
    trade.entry_price != null &&
    exitPrice != null &&
    Number(exitPrice) === Number(trade.entry_price) &&
    pnlGross === 0;
  const status = isZeroFill ? "cancelled" : "closed";

  // IDEMPOTENT (anti double-book): hanya tutup record yang MASIH terbuka
  // (close_time IS NULL). Bila dua engine/dua proses (mis. resume race lintas
  // restart, atau akun ber-netting yang dibaca banyak engine) mencoba menutup
  // trade yang sama, hanya penulis PERTAMA yang berlaku; sisanya no-op.
  // Mengembalikan { applied } agar pemanggil melewati log/notifikasi/stats ganda.
  const { rowCount } = await pool.query(
    `UPDATE trades
     SET exit_price = $2, pnl = $3, pnl_pct = $4, fee = $5, funding = $6, reason = $7, close_time = $8, status = $9,
         exit_context = COALESCE($10::jsonb, exit_context)
     WHERE id = $1 AND close_time IS NULL`,
    [
      tradeId,
      exitPrice,
      pnl,
      resolvedPct,
      feeVal,
      fundingVal,
      reason,
      closeTime ? new Date(closeTime).toISOString() : new Date().toISOString(),
      status,
      exitCtxJson,
    ]
  );
  return { applied: rowCount === 1 };
}

async function getTrades({ sessionId = null, symbol = null, limit = 100, userId = null } = {}) {
  // FIX IDOR: return hanya trade dari sesi milik userId (strict).
  if (userId) {
    const { rows } = await pool.query(
      `SELECT t.* FROM trades t
       INNER JOIN bot_sessions s ON s.id = t.session_id
       WHERE s.user_id = $1
         AND ($2::int  IS NULL OR t.session_id = $2)
         AND ($3::text IS NULL OR t.symbol     = $3)
       ORDER BY t.open_time DESC
       LIMIT $4`,
      [userId, sessionId, symbol, Math.min(limit, 1000)]
    );
    return rows;
  }
  const { rows } = await pool.query(
    `SELECT * FROM trades
     WHERE ($1::int  IS NULL OR session_id = $1)
       AND ($2::text IS NULL OR symbol     = $2)
     ORDER BY open_time DESC
     LIMIT $3`,
    [sessionId, symbol, Math.min(limit, 1000)]
  );
  return rows;
}

// ── Admin: platform-wide trades (across ALL users) ───────────────────────────
// The admin dashboard previously queried the unused Prisma `Trade` table, which
// is never written to — real trades live in this `trades` table (written by the
// engine via insertTrade). These helpers read the real store, joined to
// bot_sessions → "User" so each row carries the owner's username.
async function getAdminTrades({ limit = 5000 } = {}) {
  const { rows } = await pool.query(
    `SELECT t.id, t.symbol, t.side, t.entry_price, t.exit_price, t.pnl,
            COALESCE(t.fee, 0) AS fee, COALESCE(t.funding, 0) AS funding,
            t.sl, t.size, t.reason, t.is_partial,
            t.status, t.open_time, t.close_time, t.strategy_name, t.dry_run,
            u.username AS username
       FROM trades t
       LEFT JOIN bot_sessions s ON s.id = t.session_id
       LEFT JOIN "User" u       ON u.id = s.user_id
      ORDER BY t.open_time DESC
      LIMIT $1`,
    [Math.min(limit, 5000)]
  );
  return rows;
}

// Admin CSV export: ALL users' trades with the SAME rich fields as the
// user-facing insight export (mapExportRow), plus the owner's username. Reads
// the real `trades` store (the Prisma Trade table is unused/empty).
async function getAdminTradesExport({ limit = 5000 } = {}) {
  const { rows } = await pool.query(
    `SELECT t.*, s.mode, s.exchange AS session_exchange, u.username AS username
       FROM trades t
       LEFT JOIN bot_sessions s ON s.id = t.session_id
       LEFT JOIN "User" u       ON u.id = s.user_id
      ORDER BY t.open_time DESC
      LIMIT $1`,
    [Math.min(limit, 5000)]
  );
  return rows.map(r => ({ ...mapExportRow(r), user: r.username || "" }));
}

// Admin: aggregate performance per strategy across ALL users (ADMIN-BE-08 /
// strategy-stats). Reads the REAL trades store. `sinceDays` optionally limits
// to the trailing window (null = all time). Untracked trades (no strategy_name)
// are grouped under "Untracked" so the totals always reconcile.
async function getAdminStrategyStats({ sinceDays = null } = {}) {
  const params = [];
  let timeFilter = "";
  if (sinceDays && Number.isFinite(sinceDays)) {
    params.push(sinceDays);
    timeFilter = `WHERE t.open_time >= now() - ($${params.length} || ' days')::interval`;
  }
  const { rows } = await pool.query(
    `SELECT COALESCE(t.strategy_name, 'Untracked')                                                        AS strategy,
            COUNT(*)::int                                                                                  AS total,
            COUNT(*) FILTER (WHERE t.close_time IS NOT NULL)::int                                          AS closed,
            COUNT(*) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl > 0)::int                            AS wins,
            COALESCE(SUM((t.pnl - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
              FILTER (WHERE t.close_time IS NOT NULL), 0)::float                                            AS net_pnl,
            COALESCE(AVG((t.pnl - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
              FILTER (WHERE t.close_time IS NOT NULL), 0)::float                                            AS avg_pnl
       FROM trades t
       ${timeFilter}
      GROUP BY COALESCE(t.strategy_name, 'Untracked')
      ORDER BY total DESC`,
    params
  );
  return rows;
}

// Daily PnL per strategy for time-series line chart (Admin strategy-pnl-history endpoint).
// Returns rows [{day: "2026-06-10", strategy: "ADAPTIVE_FUSION", daily_pnl: 5.5}, ...]
// covering the trailing `sinceDays` window (null = all time). Only closed trades are counted.
async function getAdminStrategyPnlHistory({ sinceDays = null } = {}) {
  const windowClause =
    sinceDays != null
      ? "AND close_time >= now() - ($1 || ' days')::interval"
      : "";
  const params = sinceDays != null ? [sinceDays] : [];
  const { rows } = await pool.query(
    `SELECT date_trunc('day', close_time)::date::text AS day,
            COALESCE(strategy_name, 'Untracked')       AS strategy,
            SUM(pnl)::float                             AS daily_pnl
       FROM trades
      WHERE close_time IS NOT NULL
        AND pnl IS NOT NULL
        ${windowClause}
      GROUP BY day, strategy
      ORDER BY day ASC`,
    params
  );
  return rows;
}

// Platform-wide trade KPIs for the admin dashboard + stat cards.
async function getAdminTradeStats() {
  // SEMUA metrik trading (win/loss, profit factor, expectancy, gross pnl)
  // dihitung pada pnl GROSS (sebelum biaya) agar internally consistent — Profit
  // Factor, Expectancy, dan Gross PnL memakai basis yang sama. Biaya exchange
  // (fee + funding) TIDAK dibakar diam-diam ke dalam "net pnl"; ia dikeluarkan
  // sebagai `total_fee` dan ditampilkan sebagai KPI terpisah "Fee Exchange",
  // sehingga admin melihat dua komponen jelas: hasil trading kotor vs biaya.
  // (Sebelumnya net_pnl = pnl-fee-funding sementara metrik lain gross → panel
  // menampilkan PF/Expectancy POSITIF tapi Net PnL NEGATIF. Lihat memory
  // gross-vs-net fee fix.)
  const { rows } = await pool.query(
    `SELECT
       COUNT(*)::int                                                                        AS total,
       COUNT(*) FILTER (WHERE t.open_time >= date_trunc('day', now()))::int                 AS today,
       COUNT(*) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl IS NOT NULL)::int           AS closed,
       COUNT(*) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl > 0)::int                   AS wins,
       COUNT(*) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl <= 0)::int                  AS losses,
       -- Gross trading PnL (fee & funding DIKECUALIKAN) — konsisten dgn PF & expectancy
       COALESCE(SUM(t.pnl) FILTER (WHERE t.close_time IS NOT NULL), 0)::float                AS net_pnl,
       COALESCE(SUM(t.pnl) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl > 0), 0)::float  AS gross_pnl,
       COALESCE(SUM(t.pnl) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl <= 0), 0)::float AS gross_loss,
       COALESCE(AVG(t.pnl) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl > 0), 0)::float  AS avg_win,
       COALESCE(AVG(t.pnl) FILTER (WHERE t.close_time IS NOT NULL AND t.pnl <= 0), 0)::float AS avg_loss,
       -- Biaya exchange (fee + funding) — ditampilkan TERPISAH sebagai "Fee Exchange"
       COALESCE(SUM(COALESCE(t.fee,0) + COALESCE(t.funding,0)) FILTER (WHERE t.close_time IS NOT NULL), 0)::float AS total_fee
     FROM trades t`
  );
  return rows[0] || { total: 0, today: 0, closed: 0, wins: 0, losses: 0, net_pnl: 0, gross_pnl: 0, gross_loss: 0, avg_win: 0, avg_loss: 0, total_fee: 0 };
}

async function getTradeStats(sessionId, userId = null) {
  // FIX IDOR: stats hanya untuk sesi milik userId (strict).
  const params = [sessionId];
  let ownership = "";
  if (userId) {
    params.push(userId);
    ownership = ` AND EXISTS (SELECT 1 FROM bot_sessions s
                   WHERE s.id = t.session_id
                     AND s.user_id = $${params.length})`;
  }
  const { rows } = await pool.query(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) AS wins,
       SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END) AS losses,
       SUM(pnl) AS total_pnl,
       SUM(COALESCE(fee,0) + COALESCE(funding,0)) AS total_fee,
       SUM(pnl - COALESCE(fee,0) - COALESCE(funding,0)) AS net_pnl,
       AVG(pnl) AS avg_pnl,
       MAX(pnl) AS best_trade,
       MIN(pnl) AS worst_trade
     FROM trades t
     WHERE t.session_id = $1 AND t.close_time IS NOT NULL
       AND t.status IS DISTINCT FROM 'cancelled'${ownership}`,
    params
  );
  return rows[0];
}

/**
 * Statistik risk HARI INI (UTC) lintas-sesi untuk satu user+symbol+mode.
 * Dipakai saat bot startup untuk MEMULIHKAN circuit-breaker (#3) — agar batas
 * daily-loss / loss-streak / max-trade tidak tereset oleh restart/redeploy.
 * Net = pnl - fee - funding (konsisten dengan akuntansi balance riil).
 */
async function getTodayRiskStats({ userId = null, symbol = null, dryRun = null } = {}) {
  const params = [];
  const conds = [
    `t.close_time IS NOT NULL`,
    `t.pnl IS NOT NULL`,
    `t.status IS DISTINCT FROM 'cancelled'`,
    `(t.close_time AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date`,
  ];
  if (userId) { params.push(userId); conds.push(`s.user_id = $${params.length}`); }
  if (symbol) { params.push(symbol); conds.push(`t.symbol = $${params.length}`); }
  if (dryRun !== null) { params.push(dryRun ? 1 : 0); conds.push(`t.dry_run = $${params.length}`); }

  const { rows } = await pool.query(
    `SELECT t.pnl, t.fee, t.funding
     FROM trades t
     LEFT JOIN bot_sessions s ON s.id = t.session_id
     WHERE ${conds.join(" AND ")}
     ORDER BY t.close_time ASC`,
    params
  );

  let dailyLoss = 0;
  let consecLoss = 0;
  for (const r of rows) {
    const net = (r.pnl || 0) - (r.fee || 0) - (r.funding || 0);
    if (net < 0) { dailyLoss += Math.abs(net); consecLoss += 1; }
    else { consecLoss = 0; }
  }
  return { dailyLoss, dailyTradeCount: rows.length, consecLoss };
}

async function getOpenTrades(sessionId) {
  const { rows } = await pool.query(
    `SELECT * FROM trades WHERE session_id = $1 AND close_time IS NULL`,
    [sessionId]
  );
  return rows;
}

/**
 * Export data trade lengkap dengan snapshot indikator — untuk analitik / ML.
 * Hanya trade yang sudah tertutup (punya exit_price dan pnl).
 */
/**
 * Export trade untuk CSV — sama dengan data yang ditampilkan di Riwayat Akun.
 * Tidak memerlukan snapshot indikator (berbeda dengan getInsights).
 */
async function getTradesExport({ symbol = null, dryRun = null, limit = 5000, userId = null } = {}) {
  const params = [];
  let i = 1;
  let where = "1=1";

  if (userId) {
    where = `s.user_id = $${i++}`;
    params.push(userId);
  }
  if (symbol) { where += ` AND t.symbol = $${i++}`; params.push(symbol); }
  if (dryRun !== null) { where += ` AND t.dry_run = $${i++}`; params.push(dryRun ? 1 : 0); }
  params.push(Math.min(limit, 5000));

  const { rows } = await pool.query(
    `SELECT t.*, s.mode, s.exchange AS session_exchange
     FROM trades t
     LEFT JOIN bot_sessions s ON s.id = t.session_id
     WHERE ${where}
     ORDER BY t.open_time DESC
     LIMIT $${i}`,
    params
  );

  return rows.map(mapExportRow);
}

/**
 * Pure mapper: baris DB `trades` → objek export (CSV/JSON). Diekspos terpisah agar
 * bisa diunit-test tanpa DB. Menangani BUG-001/002/003/006/008 + FEAT-001.
 */
function mapExportRow(row) {
  const ind = safeParseJSON(row.indicators);
  const isOpen = !row.close_time;
  const isCancelled = row.status === "cancelled";
  const pnl = row.pnl ?? 0;
  const fee = row.fee ?? 0;
  const funding = row.funding ?? 0;
  const pnlNet = pnl - fee - funding;

  // BUG-001: strategi dari kolom denormalisasi; fallback ke blob lama untuk
  // baris pra-migrasi. Prefer winning racer over umbrella engine key.
  const strategy =
    row.strategy_name
    ?? ind?.winningComponent
    ?? ind?.firedByStrategy
    ?? ind?.strategy
    ?? "Untracked";

  // FEAT-001: Planned R:R = |tp-entry| / |entry-sl|; Actual R:R (R-multiple)
  // = pnlNet / plannedRisk, plannedRisk = |entry-sl| * size.
  const entry = row.entry_price;
  const plannedRR =
    row.tp != null && row.sl != null && Math.abs(entry - row.sl) > 0
      ? parseFloat((Math.abs(row.tp - entry) / Math.abs(entry - row.sl)).toFixed(2))
      : null;
  const plannedRisk =
    row.sl != null && row.size != null ? Math.abs(entry - row.sl) * row.size : null;
  const actualRR =
    !isOpen && plannedRisk && plannedRisk > 0
      ? parseFloat((pnlNet / plannedRisk).toFixed(2))
      : null;
  const durationMs =
    !isOpen && row.open_time && row.close_time
      ? new Date(row.close_time).getTime() - new Date(row.open_time).getTime()
      : null;

  // BUG-008: field exit/close kosong untuk trade open → tampilkan 'N/A'.
  const NA = "N/A";
  const conf = ind?.confidence;
  const confidenceOut =
    conf == null
      ? NA
      : typeof conf === "object"
        ? (conf.Scalping ?? conf.Intraday ?? conf.Swing ?? conf.A ?? conf.B ?? conf.C ?? NA)
        : conf;

  return {
    id:          row.id,
    sessionId:   row.session_id,
    symbol:      row.symbol,
    side:        row.side,
    entryPrice:  entry,
    exitPrice:   isOpen ? NA : row.exit_price,
    sl:          row.sl,
    tp:          row.tp,
    size:        row.size,
    pnl:         isOpen ? NA : pnl,
    fee:         isOpen ? NA : fee,
    funding:     isOpen ? NA : funding,
    pnlNet:      isOpen ? NA : pnlNet,
    pnlPct:      isOpen ? NA : (row.pnl_pct ?? null),
    reason:      isOpen ? NA : (row.reason ?? NA),
    exitReason:  isOpen ? NA : (ind?.exitReason ?? row.reason ?? NA),
    entryReasons: isOpen ? NA : (ind?.entryReasons ?? NA),
    confidence:  confidenceOut,
    htfTrend:    ind?.htfTrend ?? NA,
    dailyRegime: ind?.dailyRegime ?? NA,
    component:   ind?.winningComponent ?? ind?.component ?? NA,
    // Internal ML/RAG validation needs the entry-time feature snapshot. Older
    // rows may not have one; callers must treat null as missing data.
    entryContext: row.entry_context ? safeParseJSON(row.entry_context) : null,
    atr:         ind?.atr ?? row.atr ?? NA,
    dryRun:      row.dry_run === 1,
    mode:        row.mode ?? null,
    exchange:    row.session_exchange ?? null,
    strategy,
    // BUG-006: status dalam bahasa Inggris.
    status:      isOpen ? "Open" : (isCancelled ? "Cancelled" : "Closed"),
    openTime:    row.open_time,
    closeTime:   isOpen ? NA : row.close_time,
    isPartial:   row.is_partial === 1,
    // FEAT-001
    duration:    isOpen ? NA : formatDuration(durationMs),
    plannedRR:   plannedRR ?? NA,
    actualRR:    isOpen ? NA : (actualRR ?? NA),
    // BUG-003: trade cancelled tidak dihitung win/loss.
    result:      isOpen ? NA : (isCancelled ? "cancelled" : (pnl > 0 ? "win" : "loss")),
  };
}


async function getInsights({ symbol = null, dryRun = null, limit = 500, userId = null } = {}) {
  // Trade tertutup saja; kolom indicators opsional (trade lama bisa NULL → field indikator kosong).
  let where = `t.close_time IS NOT NULL`;
  const params = [];
  let i = 1;
  if (symbol) { where += ` AND t.symbol = $${i++}`; params.push(symbol); }
  if (dryRun !== null) { where += ` AND t.dry_run = $${i++}`; params.push(dryRun ? 1 : 0); }
  // Cegah IDOR: sebelumnya endpoint ini membocorkan SEMUA trade+PnL semua user.
  if (userId) { where += ` AND s.user_id = $${i}`; params.push(userId); }
  params.push(Math.min(limit, 5000));

  const { rows } = await pool.query(
    `SELECT t.*, s.mode, s.exchange AS _exchange
     FROM trades t
     LEFT JOIN bot_sessions s ON s.id = t.session_id
     WHERE ${where}
     ORDER BY t.open_time DESC
     LIMIT $${params.length}`,
    params
  );

  return rows.map((row) => {
    const ind = safeParseJSON(row.indicators) || {};
    const entry = row.entry_price;
    const atrVal = ind.atr ?? row.atr ?? null;
    return {
      rsi:          ind.rsi          ?? null,
      atr:          atrVal,
      atrPct:       ind.atrPct ?? (atrVal && entry ? parseFloat(((atrVal / entry) * 100).toFixed(3)) : null),
      volumeRatio:  ind.volumeRatio  ?? null,
      emaFast:      ind.emaFast      ?? null,
      emaSlow:      ind.emaSlow      ?? null,
      emaTrendBias: ind.emaTrendBias ?? null,
      htfTrend:     ind.htfTrend     ?? null,
      strategy:     row.strategy_name ?? ind.strategy ?? ind.firedByStrategy ?? null,
      entryMode:    ind.entryMode    ?? null,
      side:         row.side,
      symbol:       row.symbol,
      entryPrice:   row.entry_price,
      exitPrice:    row.exit_price,
      sl:           row.sl,
      tp:           row.tp,
      size:         row.size,
      pnl:          row.pnl,
      fee:          row.fee ?? 0,
      funding:      row.funding ?? 0,
      pnlNet:       (row.pnl ?? 0) - (row.fee ?? 0) - (row.funding ?? 0),
      pnlPct:       row.pnl_pct,
      reason:       row.reason,
      dryRun:       row.dry_run === 1,
      openTime:     row.open_time,
      closeTime:    row.close_time,
      result:       row.status === "cancelled" ? "cancelled" : (row.pnl > 0 ? "win" : "loss"),
      // R-multiple SIDE-AWARE: untuk SHORT, profit = harga turun, jadi selisih
      // dibalik. Sebelumnya tanpa arah → SHORT loss tampil +1 (tanda terbalik).
      // Guard risk=0 (entry==SL) mencegah Infinity (QA-002).
      rMultiple:    (() => {
        if (!row.sl || !row.entry_price || row.exit_price == null) return null;
        const risk = Math.abs(row.entry_price - row.sl);
        if (!(risk > 0)) return null;
        const dir = row.side === "SHORT" ? -1 : 1;
        return parseFloat((((row.exit_price - row.entry_price) * dir) / risk).toFixed(2));
      })(),
    };
  });
}

/**
 * Ambil semua posisi terbuka (close_time IS NULL) untuk symbol tertentu,
 * lintas SEMUA sesi — digunakan saat bot restart untuk restore posisi lama.
 */
async function getOpenTradesBySymbol(symbol, userId = null) {
  // FIX IDOR/cross-user: bila userId diberikan, HANYA kembalikan orphan dari sesi
  // milik user tsb. Tanpa ini, engine user A bisa meng-klaim & menutup posisi
  // terbuka milik user B pada simbol yang sama (akun terpisah → data bocor + PnL
  // salah). userId null hanya untuk pemakaian internal/tes tanpa konteks user.
  const params = [symbol];
  let ownership = "";
  if (userId != null) {
    params.push(userId);
    ownership = ` AND s.user_id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT t.*, s.exchange AS _exchange
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE t.symbol = $1 AND t.close_time IS NULL${ownership}
     ORDER BY t.open_time ASC`,
    params
  );
  return rows;
}

/**
 * Ambil SEMUA posisi terbuka milik satu user lintas semua simbol dalam SATU query.
 * Dipakai GET /bots agar tidak fan-out N query (1 per bot) ke pool — penting saat
 * banyak bot sehingga poll tidak menyedot seluruh koneksi pool saat start serentak.
 * @returns {Promise<Map<string, Array>>} symbol → array trade terbuka
 */
async function getOpenTradesByUser(userId) {
  if (userId == null) return new Map();
  const { rows } = await pool.query(
    `SELECT t.*, s.exchange AS _exchange
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE t.close_time IS NULL AND s.user_id = $1
     ORDER BY t.open_time ASC`,
    [userId]
  );
  const bySymbol = new Map();
  for (const r of rows) {
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol).push(r);
  }
  return bySymbol;
}

/**
 * Hitung JUMLAH posisi TERBUKA (close_time IS NULL) milik satu user LINTAS SEMUA
 * simbol/strategi. Sumber kebenaran tunggal untuk gate "per-tier account
 * open-position cap" (fix meter Account Risk "8 / 4"): cap menghitung posisi
 * terbuka NYATA dari tabel trades, BUKAN AccountCoordinator.reservations.size
 * (yang = jumlah slot strategi ter-arm saat bot START, bisa ~100 utk 27 bot →
 * akan memblokir semua entry). Mode dry-run & live tersimpan di kolom yang sama;
 * `dryRun` opsional memfilter t.dry_run agar konsisten dengan MultiStrategy
 * Coordinator.canEnter (yang juga memfilter per-mode).
 * @param {string} userId
 * @param {boolean|null} [dryRun=null]  null = semua mode, true/false = filter mode
 * @returns {Promise<number>} jumlah posisi terbuka
 */
async function countOpenTradesByUser(userId, dryRun = null) {
  if (userId == null) return 0;
  const params = [userId];
  let where = `t.close_time IS NULL AND s.user_id = $1`;
  if (dryRun != null) { params.push(dryRun ? 1 : 0); where += ` AND t.dry_run = $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS open_count
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE ${where}`,
    params
  );
  return rows[0]?.open_count || 0;
}

/**
 * Batch-fetch open position count + realised net PnL per (userId, symbol)
 * for the admin bots table. Returns real data from the pg trade store, not
 * the unused Prisma Trade model. One query over all provided userIds.
 * @param {string[]} userIds
 * @returns {Promise<Map<string, {openCount:number, openSide:string|null, netPnl:number}>>}
 *   key = "userId:symbol"
 */
async function getBotsStats(userIds) {
  if (!userIds || userIds.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT s.user_id, s.symbol,
     COUNT(*) FILTER (WHERE t.close_time IS NULL)::int                      AS open_count,
     MAX(t.side) FILTER (WHERE t.close_time IS NULL)                        AS open_side,
     COALESCE(SUM((COALESCE(t.pnl,0) - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
              FILTER (WHERE t.close_time IS NOT NULL), 0)                   AS net_pnl
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE s.user_id = ANY($1)
     GROUP BY s.user_id, s.symbol`,
    [userIds]
  );
  const map = new Map();
  for (const r of rows) {
    map.set(`${r.user_id}:${r.symbol}`, {
      openCount: r.open_count  || 0,
      openSide:  r.open_side   || null,
      netPnl:    parseFloat(r.net_pnl) || 0,
    });
  }
  return map;
}

/**
 * Batch-fetch net PnL per symbol for all closed trades of a user.
 * Used by GET /bots to show accurate ROI on stopped bots without N queries.
 * @returns {Promise<Map<string, number>>} symbol → net PnL (pnl - fee - funding)
 */
async function getClosedPnlByUser(userId) {
  if (userId == null) return new Map();
  const { rows } = await pool.query(
    `SELECT s.symbol,
     SUM(COALESCE(t.pnl,0) - COALESCE(t.fee,0) - COALESCE(t.funding,0)) AS net_pnl
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE s.user_id = $1 AND t.close_time IS NOT NULL
     GROUP BY s.symbol`,
    [userId]
  );
  const map = new Map();
  for (const r of rows) map.set(r.symbol, parseFloat(r.net_pnl) || 0);
  return map;
}

/**
 * Hitung posisi TERBUKA (close_time IS NULL) untuk satu user+symbol+mode.
 * Sumber kebenaran tunggal untuk gate cap-per-koin (canEnter) — agar cap
 * menghormati SEMUA posisi terbuka di DB, bukan hanya yang ada di memori engine
 * live (mencegah penumpukan posisi baru di atas orphan yang belum ter-monitor).
 * @returns {Promise<Array<{id:number, side:string}>>}
 */
async function getOpenPositionsForGate({ symbol, userId = null, dryRun = null }) {
  const params = [symbol];
  let where = `t.symbol = $1 AND t.close_time IS NULL`;
  if (userId != null) { params.push(userId); where += ` AND s.user_id = $${params.length}`; }
  if (dryRun != null) { params.push(dryRun ? 1 : 0); where += ` AND t.dry_run = $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT t.id, t.side
     FROM trades t
     JOIN bot_sessions s ON s.id = t.session_id
     WHERE ${where}`,
    params
  );
  return rows;
}

// Aggregate trade stats across ALL users for the Admin Users list.
// Returns Map<userId, { trades, netPnl, wins }> from the real trades store.
async function getAllUsersTradeStats() {
  const { rows } = await pool.query(
    `SELECT s.user_id                                                                            AS user_id,
            COUNT(*) FILTER (WHERE t.close_time IS NOT NULL AND t.status = 'closed')::int      AS trades,
            COALESCE(SUM((t.pnl - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
              FILTER (WHERE t.close_time IS NOT NULL AND t.status = 'closed'), 0)::float         AS net_pnl,
            COALESCE(SUM(COALESCE(t.fee,0) + COALESCE(t.funding,0))
              FILTER (WHERE t.close_time IS NOT NULL AND t.status = 'closed'), 0)::float         AS total_fee,
            COUNT(*) FILTER (WHERE t.pnl > 0 AND t.close_time IS NOT NULL AND t.status = 'closed')::int AS wins
       FROM bot_sessions s
       LEFT JOIN trades t ON t.session_id = s.id
      WHERE s.user_id IS NOT NULL
      GROUP BY s.user_id`
  );
  return new Map(rows.map(r => [r.user_id, {
    trades: r.trades || 0,
    netPnl: Number((r.net_pnl || 0).toFixed(2)),
    totalFee: Number((r.total_fee || 0).toFixed(2)),
    wins:   r.wins || 0,
  }]));
}

// Per-user trade stats for Admin User Detail page.
// Reads from the REAL trades store (raw SQL) joined via bot_sessions.
// Returns { trades, netPnl, wins, winRate, openPositions, botStats[] }
async function getUserTradeStats(userId) {
  if (!userId) return { trades: 0, netPnl: 0, wins: 0, winRate: 0, openPositions: 0, botStats: [] };
  const [kpiRes, botRes] = await Promise.all([
    pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE t.status != 'cancelled')::int                                     AS trades,
         COALESCE(SUM((t.pnl - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
           FILTER (WHERE t.close_time IS NOT NULL AND t.status = 'closed'), 0)::float              AS net_pnl,
         COUNT(*) FILTER (WHERE t.pnl > 0 AND t.close_time IS NOT NULL)::int                       AS wins,
         COUNT(*) FILTER (WHERE t.close_time IS NULL AND t.status = 'open')::int                   AS open_positions
       FROM trades t
       JOIN bot_sessions s ON t.session_id = s.id
       WHERE s.user_id = $1`,
      [userId]
    ),
    pool.query(
      `SELECT s.symbol,
              COUNT(*) FILTER (WHERE t.status != 'cancelled')::int AS total_trades,
              COALESCE(SUM((t.pnl - COALESCE(t.fee,0) - COALESCE(t.funding,0)))
                FILTER (WHERE t.close_time IS NOT NULL AND t.status = 'closed'), 0)::float AS net_pnl
         FROM bot_sessions s
         LEFT JOIN trades t ON t.session_id = s.id
        WHERE s.user_id = $1
        GROUP BY s.symbol`,
      [userId]
    ),
  ]);
  const k = kpiRes.rows[0] || {};
  const trades = k.trades || 0;
  const wins = k.wins || 0;
  return {
    trades,
    netPnl:        Number((k.net_pnl || 0).toFixed(2)),
    wins,
    winRate:       trades > 0 ? Number(((wins / trades) * 100).toFixed(1)) : 0,
    openPositions: k.open_positions || 0,
    botStats:      botRes.rows || [],
  };
}

module.exports = {
  insertTrade,
  backfillTradeStrategyNames,
  backfillMlReadinessFields,
  getAdminTradeSymbols,
  closeTrade,
  getTrades,
  getAdminTrades,
  getAdminTradesExport,
  getAdminStrategyStats,
  getAdminStrategyPnlHistory,
  getAdminTradeStats,
  getTradeStats,
  getTodayRiskStats,
  getOpenTrades,
  getTradesExport,
  mapExportRow,
  getInsights,
  getOpenTradesBySymbol,
  getOpenTradesByUser,
  countOpenTradesByUser,
  getBotsStats,
  getClosedPnlByUser,
  getOpenPositionsForGate,
  getAllUsersTradeStats,
  getUserTradeStats,
};
