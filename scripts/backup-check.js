// Checks a restored backup against the manifest written when it was made.
// Used by scripts/verify-backup.sh.
//
//   node scripts/backup-check.js --manifest manifest.json --db restored.sqlite --part ntx-history
//
// Passes only if integrity_check is "ok" and every table's row count and newest
// key equal what the manifest recorded from the dump AND what the live database
// held up to the same key at backup time.

import { readFileSync } from "node:fs";
import { fingerprint, compare } from "./backup-d1.js";

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const manifest = JSON.parse(readFileSync(arg("--manifest"), "utf8"));
const part = arg("--part") || "ntx-history";
const want = manifest.files[part]?.tables;
if (!want) throw new Error(`manifest has no "${part}" file`);

const got = fingerprint(arg("--db"));
const problems = [];
if (got.integrity !== "ok") problems.push(`integrity_check: ${got.integrity}`);
for (const i of manifest.files[part].indexes || []) if (!got.indexes.includes(i)) problems.push(`index ${i}: missing from the restored copy`);
for (const [t, w] of Object.entries(want)) {
  const g = got.tables[t];
  if (!g) { problems.push(`${t}: missing from the restored copy`); continue; }
  if (g.rows !== w.rows) problems.push(`${t}: restored ${g.rows} rows, manifest ${w.rows}`);
  if (w.maxKey !== undefined && g.maxKey !== w.maxKey) problems.push(`${t}: restored newest ${g.maxKey}, manifest ${w.maxKey}`);
}
const live = Object.fromEntries(Object.keys(want).map((t) => [t, manifest.live[t]]));
problems.push(...compare(got.tables, live).problems);

console.table(Object.fromEntries(Object.entries(want).map(([t, w]) => [t, { restored: got.tables[t]?.rows, manifest: w.rows, "live at backup": manifest.live[t]?.rows, newest: w.maxKey ?? "" }])));
console.log(`integrity_check: ${got.integrity}; indexes: ${got.indexes.join(", ") || "none"}`);
if (problems.length) { for (const p of problems) console.error(`FAIL: ${p}`); process.exit(1); }
console.log(`PASS: the restored ${part} copy matches the manifest and the live database at backup time.`);
