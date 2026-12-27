// ─────────────────────────────────────────────────────────────────────────────
// wsHub.js — authenticated WebSocket hub (per-user filtered broadcast) and the
// BotEngine event bridge (log/status → WS, 1s per-symbol status debounce).
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

const { WebSocketServer } = require("ws");
const BotEngine = require("#modules/trading/application/BotEngine.js");
const AuthService = require("#modules/auth/services/AuthService.js");

// ── WebSocket Setup ───────────────────────────────────────────────────────
function wsAuthUserId(req) {
  try {
    const url = new URL(req.url, "http://localhost");
    const token = url.searchParams.get("token");
    if (!token) return null;
    const payload = AuthService.verifyAccessToken(token);
    return payload?.userId ?? null;
  } catch {
    return null;
  }
}

function createWsHub({ server, getAllBots }) {
  const wss = new WebSocketServer({ server, path: "/ws" });

  // Helper: ekstrak userId dari JWT di WS handshake request.
  // Token bisa datang dari query string (?token=...) atau header Sec-WebSocket-Protocol.
  wss.on("connection", (ws, req) => {
    const clientIp = req.headers["x-forwarded-for"] || req.socket.remoteAddress;

    // FIX: autentikasi WS saat koneksi — tolak koneksi tanpa token valid.
    const wsUserId = wsAuthUserId(req);
    if (!wsUserId) {
      ws.close(4401, "Unauthorized");
      console.log(`[WS] Rejected unauthenticated connection from ${clientIp}`);
      return;
    }
    ws.userId = wsUserId;
    console.log(`[WS] Client connected: ${clientIp} (user: ${wsUserId})`);

    // Snapshot status live per bot saat koneksi WS dibuka. HANYA status (bukan log).
    //
    // PENTING: log TIDAK lagi di-replay di sini. Sebelumnya tiap reconnect membanjiri
    // client dengan ≤100 log × N bot (mis. 9 bot = ~900 frame) — itulah penyebab
    // "logs muncul tiap 2 detik" & kartu "loncat-loncat": tiap kali server restart
    // (OOM) → WS putus → reconnect → replay storm → re-render massal. Log sudah
    // di-hydrate FE dari DB (GET /bots/logs) + localStorage, jadi replay WS redundan.
    // FIX: hanya kirim snapshot status milik userId yang terautentikasi.
    getAllBots(wsUserId).forEach((instance) => {
      const symbol = instance.config?.symbol;
      if (!symbol) return;
      if (ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ type: "status", symbol, data: instance.getState() }));
        } catch { /* client mungkin sudah disconnect */ }
      }
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw);
        // Heartbeat: FE kirim {type:"ping"} tiap 30s. Balas pong agar koneksi
        // dianggap hidup oleh client & proxy (cegah putus saat idle).
        if (msg.type === "ping") {
          if (ws.readyState === 1) ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        // Handle WebSocket messages (bot logs, real-time data, etc.)
        if (msg.type === "subscribe" && msg.botSymbol) {
          ws.botSymbol = msg.botSymbol;
        }
      } catch (err) {
        console.error("[WS] Message parse error:", err.message);
      }
    });

    ws.on("close", () => {
      console.log(`[WS] Client disconnected: ${clientIp} (user: ${wsUserId})`);
    });

    ws.on("error", (err) => {
      console.error("[WS] Error:", err.message);
    });
  });

  // Broadcast bot logs + status ke WebSocket clients.
  // FIX: hanya kirim ke client yang userId-nya cocok dengan pemilik bot.
  //
  // PERF (300+ bots): status events di-debounce 1s per-symbol agar 900 engines
  // yang ticking serentak tidak membanjiri WS client dengan 15 frames/detik.
  // Log events tidak di-debounce — tiap entry langsung dikirim.
  const _wsStatusDebounce = new Map(); // symbol → { timer, payload }

  function _broadcastToClients(botUserId, symbol, payload) {
    wss.clients.forEach((client) => {
      if (
        client.readyState === 1 &&
        client.userId === botUserId &&
        (!client.botSymbol || client.botSymbol === symbol)
      ) {
        try {
          client.send(JSON.stringify(payload));
        } catch { /* client mungkin sudah disconnect */ }
      }
    });
  }

  const originalEmit = BotEngine.prototype.emit;
  BotEngine.prototype.emit = function (event, ...args) {
    const symbol    = this.config?.symbol;
    const botUserId = this.config?.userId;
    if (!symbol) return originalEmit.call(this, event, ...args);

    if (event === "log") {
      _broadcastToClients(botUserId, symbol, { type: "log", symbol, data: args[0] });
    } else if (event === "status") {
      // Engine bagian dari MultiStrategyCoordinator → siarkan STATE TERAGREGASI
      // koordinator (modal/PnL/posisi gabungan 4 strategi), bukan state parsial 1
      // engine. Tanpa ini, status teragregasi hanya muncul saat poll 60s → kartu FE
      // tampak "tidak update" walau bot ticking tiap 30s–5m.
      const coord = this.config?.groupCoordinator;
      const statusData = (coord && typeof coord.getState === "function")
        ? coord.getState()
        : args[0];

      // Debounce: batalkan timer sebelumnya, set ulang dengan payload terbaru.
      // Ini memastikan hanya 1 status frame/detik per symbol yang dikirim ke FE
      // walau banyak engine emit status dalam waktu bersamaan.
      const existing = _wsStatusDebounce.get(symbol);
      if (existing) clearTimeout(existing.timer);

      const payload = { type: "status", symbol, data: statusData };
      const timer = setTimeout(() => {
        _wsStatusDebounce.delete(symbol);
        _broadcastToClients(botUserId, symbol, payload);
      }, 1000);
      _wsStatusDebounce.set(symbol, { timer, payload });
    }

    return originalEmit.call(this, event, ...args);
  };

  return { wss, broadcastToClients: _broadcastToClients };
}

module.exports = { createWsHub, wsAuthUserId };
