// Persistensi log bot ke PostgreSQL (Prisma BotLog)

// PrismaClient bersama (satu instance untuk seluruh proses) — lihat prismaClient.js
const prisma = require("./prismaClient");

/**
 * Simpan satu entri log ke DB (fire-and-forget dari BotEngine).
 */
async function persistBotLog({ botId, level, message, metadata = null }) {
  if (!botId || !level || !message) return;

  await prisma.botLog.create({
    data: {
      botId,
      level,
      message: String(message).slice(0, 4000),
      metadata: metadata ? JSON.stringify(metadata) : null,
    },
  });
}

/**
 * Ambil log gabungan semua bot milik user, kronologis (terbaru di akhir).
 */
async function getUserBotLogs(userId, limit = 800, symbols = null) {
  const take = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);

  const bots = await prisma.bot.findMany({
    where: {
      userId,
      ...(Array.isArray(symbols) && symbols.length ? { symbol: { in: symbols } } : {}),
    },
    select: { id: true, symbol: true },
  });

  if (bots.length === 0) return [];

  const symbolByBotId = Object.fromEntries(bots.map(b => [b.id, b.symbol]));

  const rows = await prisma.botLog.findMany({
    where:   { botId: { in: bots.map(b => b.id) } },
    orderBy: { createdAt: "desc" },
    take,
  });

  return rows
    .reverse()
    .map(row => ({
      time:   row.createdAt,
      level:  row.level,
      msg:    row.message,
      symbol: symbolByBotId[row.botId],
    }));
}

/**
 * Hapus semua log untuk bot-bot milik user — dipanggil saat user klik "Clear Logs".
 */
async function deleteUserBotLogs(userId) {
  const bots = await prisma.bot.findMany({
    where:  { userId },
    select: { id: true },
  });
  if (bots.length === 0) return 0;
  const result = await prisma.botLog.deleteMany({
    where: { botId: { in: bots.map(b => b.id) } },
  });
  return result.count;
}

module.exports = { persistBotLog, getUserBotLogs, deleteUserBotLogs };
