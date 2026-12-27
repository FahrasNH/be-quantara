// ─────────────────────────────────────────────────────────────────────────────
// health.js — public /health payload and PM2 restart-budget alerting.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const cfg = require("../config/env");
const BacktestJobService = require("#modules/backtest/services/BacktestJobService.js");
const notifier = require("#infra/notifications/TelegramNotifier.js");

const healthHandler = (req, res) => {
  const backtest = BacktestJobService.queueStats();
  const { isEmailConfigured } = require("../modules/auth/services/EmailService");
  res.json({
    ok: true,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    allowedExchanges: cfg.allowedExchanges,
    emailConfigured: isEmailConfigured(),
    appUrl: cfg.APP_URL,
    backtest,
  });
};

/**
 * P1-10: Log restart count PM2 saat boot; alert Telegram bila mendekati max_restarts.
 * PM2 set restart_time via process env (unstable restarts sejak min_uptime terakhir).
 */
function checkPm2RestartHealth() {
  if (!process.env.pm_id) return;

  const appName = process.env.name || "quantara";
  const restarts = parseInt(process.env.restart_time, 10) || 0;
  const maxRestarts = parseInt(process.env.PM2_MAX_RESTARTS, 10) || 10;

  console.log(`[PM2] Process "${appName}" restart_time=${restarts} (max_restarts=${maxRestarts})`);

  if (restarts >= maxRestarts) {
    const msg =
      `PM2 max_restarts (${maxRestarts}) TERLAMPAUI untuk "${appName}" — ` +
      `proses tidak akan auto-restart lagi. Butuh intervensi manual.`;
    console.error(`[PM2] ${msg}`);
    notifier.notifyError(msg);
  } else if (restarts >= Math.max(1, maxRestarts - 1)) {
    const msg =
      `PM2 restart loop: "${appName}" restart ${restarts}/${maxRestarts} — ` +
      `mendekati batas max_restarts.`;
    console.warn(`[PM2] ${msg}`);
    notifier.notifyError(msg);
  }
}

module.exports = {
  healthHandler,
  checkPm2RestartHealth,
};
