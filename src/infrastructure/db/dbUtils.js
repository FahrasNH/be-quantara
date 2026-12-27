// ─────────────────────────────────────────────────────────────────────────────
// dbUtils.js — pure helpers shared by the database repositories.
// ─────────────────────────────────────────────────────────────────────────────

"use strict";

/**
 * Serialisasi config bot dengan AMAN — buang runtime object yang tidak boleh
 * dipersist (coordinator/groupCoordinator/client/fungsi/Timeout) dan tahan
 * terhadap referensi sirkular. Mencegah "Converting circular structure to JSON".
 */
function safeStringifyConfig(config) {
  const DROP = new Set(["coordinator", "groupCoordinator", "client", "_db", "db"]);
  const seen = new WeakSet();
  return JSON.stringify(config ?? {}, (key, val) => {
    if (DROP.has(key)) return undefined;
    if (typeof val === "function") return undefined;
    if (val && typeof val === "object") {
      // Buang objek non-plain yang rawan sirkular (Timeout, Map, instance kelas runtime)
      const ctor = val.constructor && val.constructor.name;
      if (ctor && !["Object", "Array"].includes(ctor)) return undefined;
      if (seen.has(val)) return undefined;
      seen.add(val);
    }
    return val;
  });
}

/**
 * Format durasi (ms) menjadi "1h 42m" / "3m" / "45s". BUG/FEAT-001.
 */
function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "N/A";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

function safeParseJSON(str) {
  try { return JSON.parse(str); } catch { return {}; }
}

module.exports = { safeStringifyConfig, formatDuration, safeParseJSON };
