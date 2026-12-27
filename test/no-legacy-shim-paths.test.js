/**
 * Guardrail: legacy Sprint-14 shim directories must stay removed.
 *
 * The migration moved every shim target into modules/, shared/, core/ or config/.
 * This test fails if (a) any legacy directory is recreated under src/, or
 * (b) any source file imports through a legacy path again.
 *
 * Run: node test/no-legacy-shim-paths.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const SRC = path.join(ROOT, "src");

const LEGACY_DIRS = [
  "src/application",
  "src/services",
  "src/middleware",
  "src/constants",
  "src/server/routes",
  "src/server/services",
  "src/server/workers",
];

const LEGACY_IMPORT_RE = /(?:^|\/)(?:server\/(?:routes|services|workers)|src\/(?:application|services|middleware|constants))(?:\/|$)/;

const problems = [];

for (const rel of LEGACY_DIRS) {
  if (fs.existsSync(path.join(ROOT, rel))) {
    problems.push(`legacy directory exists: ${rel}`);
  }
}

function walk(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, acc);
    else if (ent.name.endsWith(".js")) acc.push(full);
  }
  return acc;
}

const files = [
  ...walk(SRC),
  ...walk(path.join(ROOT, "test")),
  ...walk(path.join(ROOT, "scripts")),
];

for (const file of files) {
  if (file === __filename) continue;
  const content = fs.readFileSync(file, "utf8");
  for (const m of content.matchAll(/require\(\s*["']([^"']+)["']\s*\)/g)) {
    const spec = m[1];
    if (!spec.startsWith("#") && LEGACY_IMPORT_RE.test(spec)) {
      problems.push(`${path.relative(ROOT, file)} imports legacy path "${spec}"`);
    }
  }
}

if (problems.length) {
  console.error("Legacy shim paths detected:\n");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

console.log(`  ✓ ${files.length} files scanned — no legacy shim directories or imports`);
console.log("\nAll legacy-shim guard checks passed.\n");
