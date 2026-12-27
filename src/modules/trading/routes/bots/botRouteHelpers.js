// ─────────────────────────────────────────────────────────────────────────────
// botRouteHelpers.js — helpers shared by the /bots route module:
// live/DB state merging, per-tier bot cap, unrealized-PnL enrichment.
// Extracted from bots-afs.js.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const prisma = require("../../../../infrastructure/db/prismaClient");
const { getUserTier } = require("../../../users/services/entitlement");
const { getMaxActiveBots, getTierConfig } = require("../../../../core/risk-engine/tierConfig");
const { pairClassifier } = require("../../../../infrastructure/classification/PairClassifier");
const db = require("../../../../infrastructure/db/database");

module.exports = function createBotRouteHelpers({ sharedClient, getBot }) {
/** Mirror BotEngine.getState() — unrealized PnL per posisi dari mark price. */
function calcPositionUnrealizedPL(position, markPrice) {
  if (position.unrealizedPL && position.unrealizedPL !== 0) return position.unrealizedPL;
  if (!markPrice || !position.entry) return 0;
  const sz = position.remainingSize || position.size || 0;
  return position.side === "LONG"
    ? (markPrice - position.entry) * sz
    : (position.entry - markPrice) * sz;
}

function sumUnrealizedPnL(positions) {
  return positions.reduce((s, p) => s + (p.unrealizedPL || 0), 0);
}

/**
 * Enforce per-tier hard cap on total bots (running + configured/stopped).
 * @param {string} userId
 * @param {{ isNewBot?: boolean }} [opts]
 * @returns {Promise<{ ok: true, cap: number, count: number, tier: string } | { ok: false, cap: number, count: number, tier: string, message: string }>}
 */
async function assertBotCap(userId, { isNewBot = true } = {}) {
  let tier;
  try {
    tier = await getUserTier(userId);
  } catch (_e) {
    tier = "FOUNDRY";
  }
  const cap = getMaxActiveBots(tier);
  const count = await prisma.bot.count({ where: { userId } });
  if (isNewBot && count >= cap) {
    const label = getTierConfig(tier)?.label ?? tier;
    return {
      ok: false,
      cap,
      count,
      tier,
      message:
        `Batas bot tier ${label} tercapai (${count}/${cap}). ` +
        `Hapus bot yang tidak dipakai atau upgrade tier untuk menambah bot.`,
    };
  }
  return { ok: true, cap, count, tier };
}

async function fetchMarkPrice(symbol) {
  if (!sharedClient?.getTicker) return null;
  try {
    const ticker = await sharedClient.getTicker(symbol);
    return ticker?.last > 0 ? ticker.last : null;
  } catch {
    return null;
  }
}

function enrichPositionsWithUnrealized(positions, markPrice) {
  return positions.map(p => ({
    ...p,
    unrealizedPL: calcPositionUnrealizedPL(p, markPrice),
  }));
}

/**
 * Gabungkan record DB dengan state live (BotEngine ATAU MultiStrategyCoordinator).
 * `openTradesMap` (opsional): Map symbol→trades hasil 1 query getOpenTradesByUser,
 * agar GET /bots tidak fan-out N query ke pool (1 per bot). Bila tidak diberikan,
 * fallback query per-symbol (dipakai endpoint single-bot).
 */
async function mergeBotWithLiveState(userId, botRecord, openTradesMap = null, tierStrategies = [], closedPnlMap = null) {
  // Posisi terbuka dari DB = sumber kebenaran yang BERTAHAN lintas restart proses
  // & warm-up engine. Dipakai sebagai fallback agar sebuah posisi terbuka TIDAK
  // pernah menghilang dari kartu hanya karena instance in-memory belum sempat
  // dipulihkan (auto-resume) atau masih warm-up. Inilah akar bug "open posisi
  // muncul/hilang antar hard-refresh": sebelumnya posisi 100% bergantung pada
  // keberadaan instance live yang tidak stabil saat server habis restart.
  async function readDbOpenPositions(enrichUnrealized = false) {
    try {
      const dbTrades = openTradesMap
        ? (openTradesMap.get(botRecord.symbol) || [])
        : await db.getOpenTradesBySymbol(botRecord.symbol, userId);
      const positions = dbTrades.map(t => ({
        id:          t.order_id || `db_${t.id}`,
        dbId:        t.id,
        side:        t.side,
        entry:       t.entry_price,
        sl:          t.sl,
        tp:          t.tp,
        size:        t.size ?? 0,
        openTime:    new Date(t.open_time).getTime(),
        atr:         t.atr,
        restoredFrom: t.session_id,
      }));
      if (!enrichUnrealized || positions.length === 0) return positions;
      const markPrice = await fetchMarkPrice(botRecord.symbol);
      return enrichPositionsWithUnrealized(positions, markPrice);
    } catch { return []; /* non-critical — fall back to empty */ }
  }

  // Tier pair (LIQUID/STABLE/VOLATILE) — di-expose agar FE bisa menampilkan
  // klasifikasi NYATA dari bot user (bukan cache FE yang ephemeral).
  const pc = pairClassifier.classify(botRecord.symbol);
  const pairTier = pc.tier;
  const pairRiskLevel = pc.riskLevel;

  const instance = getBot(userId, botRecord.symbol);
  if (instance) {
    const live = instance.getState();
    // Running instance: use live strategyGroup. If single-strategy engine (no multiStrategy),
    // fall back to tierStrategies so the card shows the tier count even if the in-memory
    // instance is a legacy BotEngine (will be upgraded on next restart).
    const liveSg = live.strategyGroup ?? botRecord.strategyGroup ?? [];
    const effectiveSg = liveSg.length > 0
      ? liveSg
      : (botRecord.dryRun ? tierStrategies : []);
    // Posisi: utamakan live (sudah di-enrich unrealizedPL/mark). Bila engine baru
    // warm-up & belum memuat posisinya, fallback ke DB → posisi tetap tampil.
    const livePositions = Array.isArray(live.openPositions) ? live.openPositions : [];
    const openPositions = livePositions.length > 0
      ? livePositions
      : await readDbOpenPositions(true);
    const unrealizedPnL = livePositions.length > 0
      ? (live.unrealizedPnL ?? sumUnrealizedPnL(openPositions))
      : sumUnrealizedPnL(openPositions);
    return {
      ...botRecord,
      ...live,
      id:          botRecord.id,
      botId:       botRecord.symbol,
      running:     botRecord.running ? live.running : false,
      starting:    botRecord.running ? (live.starting ?? false) : false,
      strategyKey: botRecord.strategyKey,
      // Modal SELALU dari DB (yang dikonfigurasi user). getState() melaporkan
      // `capital` versi engine (mis. per-strategi / agregat) yang bisa BERBEDA
      // antar warm-up vs cold → menimpa nilai DB & menimbulkan kedip $250 ↔ $1000
      // antar refresh. Kunci ke `botRecord.capital` agar Modal & denominator ROI
      // stabil dan identik di semua tampilan (dashboard, kartu bot, risk panel).
      capital:      botRecord.capital,
      startCapital: botRecord.capital,
      pairTier,
      pairRiskLevel,
      openPositions,
      openTradeCount: openPositions.length,
      unrealizedPnL,
      params: {
        // Single-strategy engine punya `instance.config`; MultiStrategyCoordinator
        // tidak (config-nya per-engine) → pakai leverage efektif dari getState (`live`).
        leverage:     instance.config?.leverage ?? live.leverage ?? null,
        riskPerTrade: instance.config?.riskPerTrade ?? null,
      },
      strategyGroup: effectiveSg,
      multiStrategy: live.multiStrategy || effectiveSg.length > 1,
    };
  }
  // Stopped / belum-resume: DB authoritative. Posisi terbuka tetap diambil dari DB
  // agar bot yang running=true (menunggu auto-resume) tetap menampilkan posisinya.
  const openPositions = await readDbOpenPositions(true);
  const unrealizedPnL = sumUnrealizedPnL(openPositions);
  const dbSg = Array.isArray(botRecord.strategyGroup) && botRecord.strategyGroup.length > 0
    ? botRecord.strategyGroup
    : (botRecord.dryRun ? tierStrategies : []);
  const historicalPnL = closedPnlMap ? (closedPnlMap.get(botRecord.symbol) ?? 0) : 0;
  return {
    ...botRecord,
    botId:          botRecord.symbol,
    running:        false,
    starting:       !!botRecord.running,
    capital:        botRecord.capital,
    startCapital:   botRecord.capital,
    pairTier,
    pairRiskLevel,
    openPositions,
    openTradeCount: openPositions.length,
    closedTrades:   botRecord.totalTrades ?? 0,
    totalPnL:       historicalPnL,
    unrealizedPnL,
    strategyGroup:  dbSg,
    multiStrategy:  dbSg.length > 1,
  };
}

  return {
    calcPositionUnrealizedPL,
    sumUnrealizedPnL,
    assertBotCap,
    fetchMarkPrice,
    enrichPositionsWithUnrealized,
    mergeBotWithLiveState,
  };
};
