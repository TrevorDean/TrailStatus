// Exports the D1 archive (ntx-history) to SQL files and checks the copy against
// the live database before anyone trusts it. Run daily by the workflow in the
// private TrevorDean/TrailStatus-backups repo, which then gzips, age-encrypts and
// uploads what this writes. See BACKUPS.md.
//
//   node scripts/backup-d1.js --out <dir>
//
// Writes <dir>/ntx-history-<stamp>.sql, <dir>/alerts-<stamp>.sql and
// <dir>/manifest.json. Exits non-zero if the dump does not match the live
// database, so a bad copy never becomes "the latest backup".
//
// Two files, because the alert_* tables are personal data (email addresses): the
// workflow keeps that file for ALERT_KEEP_DAYS only, so an unsubscribe has left
// every backup within two weeks. Everything else is kept for a year.
//
// `wrangler d1 export` BLOCKS every other query on the database while it runs
// (Cloudflare's docs). The workflow runs at :02 past the hour, just after a cron
// tick, and the export's duration is printed so it can be watched.
//
// The check is independent of the export: the dump is loaded into a scratch
// SQLite file and counted there, then the LIVE database is counted up to the
// dump's own newest key. For the append-only tables those must match exactly.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { join } from "node:path";

const DB = "ntx-history";
export const PERSONAL = ["alert_subscribers", "alert_subscriptions", "alert_sends"];
export const ALERT_KEEP_DAYS = 14;

// Append-only tables and the column that only ever grows. For these the live
// count up to the dump's newest key must equal the dump's count exactly. Every
// other table is checked by row count only, as a warning: trail_state and the
// alert tables are updated in place and may legitimately move during a backup.
export const KEYS = {
  status_events: "observed_at",
  scrape_runs: "ran_at",
  weather_hourly: "hour_ts",
  rain_hourly: "hour_ts",
  forecast_snapshots: "snapshot_ts",
  prediction_log: "made_at",
  d1_migrations: "id"
};

// The two big tables, keyed (trail_key, hour_ts). Counting them live up to the
// dump's newest key reads every row — ~380k of the ~430k reads a backup cost
// before 2026-12-17. Instead the manifest records how many rows the dump held at
// or before a SETTLED point (72 h before its newest hour: nothing writes further
// back than 48 h, except a hand-run backfill), and the next backup counts live
// only the rows after yesterday's settled point — a primary-key range read per
// trail, ~6k rows — and adds yesterday's settled count. If that disagrees with
// the dump it falls back to the full count, and only a full-count mismatch fails
// the run. Sundays (UTC) and --full always count in full.
export const INCREMENTAL = ["weather_hourly", "rain_hourly"];
export const SETTLED_S = 72 * 3600;

// The live count to check a dump table against, given yesterday's manifest.
// Returns the SQL for the cheap count and how to turn its result into a total,
// or null when only a full count will do. Pure (verify-backup.mjs).
export function incrementalCount(table, maxKey, trailKeys, prev, full) {
  const s = prev?.settled?.[table];
  if (full || !INCREMENTAL.includes(table) || !s || maxKey == null || !(s.key < maxKey) || !trailKeys.length) return null;
  return {
    sql: `SELECT COUNT(*) AS n FROM "${table}" WHERE trail_key IN (${trailKeys.map(sqlLit).join(",")}) AND hour_ts > ${s.key} AND hour_ts <= ${maxKey}`,
    base: s.rows
  };
}

const sqlLit = (v) => (typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

// Row count and newest key for every table in a SQLite file. Shared with
// verify-backup.sh (through backup-check.js), so both sides count the same way.
export function fingerprint(dbFile) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all().map((r) => r.name);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const t of tables) {
    const k = KEYS[t];
    const r = db.prepare(`SELECT COUNT(*) AS n${k ? `, MAX(${k}) AS maxKey` : ""} FROM "${t}"`).get();
    out[t] = k ? { rows: r.n, maxKey: r.maxKey } : { rows: r.n };
  }
  db.close();
  return { integrity, indexes, tables: out };
}

// Compare a dump's fingerprint with the live counts. Returns a list of problems
// (append-only mismatches) and warnings (in-place tables that moved).
export function compare(dump, live) {
  const problems = [], warnings = [];
  for (const [t, d] of Object.entries(dump)) {
    const l = live[t];
    if (!l) { problems.push(`${t}: not in the live database`); continue; }
    if (d.rows === l.rows) continue;
    (KEYS[t] ? problems : warnings).push(`${t}: dump ${d.rows} rows, live ${l.rows}`);
  }
  for (const t of Object.keys(live)) if (!dump[t]) problems.push(`${t}: missing from the dump`);
  return { problems, warnings };
}

function wrangler(args) {
  return execFileSync("npx", ["wrangler", ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}
function remote(sql) {
  const out = wrangler(["d1", "execute", DB, "--remote", "--json", `--command=${sql}`]);
  return JSON.parse(out.slice(out.indexOf("[")))[0].results || [];
}

// `--table` exports leave the indexes out (seen 2026-12-12: none of the five
// came through), so their CREATE statements are read from the live schema and
// appended. Without them a restored archive works but every weather query scans.
function exportTables(tables, file) {
  const t0 = Date.now();
  wrangler(["d1", "export", DB, "--remote", "-y", "--output", file, ...tables.flatMap((t) => ["--table", t])]);
  const seconds = (Date.now() - t0) / 1000;
  const list = tables.map(sqlLit).join(",");
  const idx = remote(`SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND tbl_name IN (${list}) ORDER BY name`)
    .map((r) => r.sql.replace(/^CREATE (UNIQUE )?INDEX /i, (m, u) => `CREATE ${u || ""}INDEX IF NOT EXISTS `) + ";");
  if (idx.length) appendFileSync(file, `\n-- indexes (added by backup-d1.js; --table exports omit them)\n${idx.join("\n")}\n`);
  return seconds;
}

function loadIntoScratch(sqlFile, dbFile) {
  rmSync(dbFile, { force: true });
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(dbFile);
  // One transaction, no journal: the dump is ~400k single-row INSERTs, and
  // committing each one took over ten minutes. It is a scratch copy.
  db.exec("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN;");
  db.exec(readFileSync(sqlFile, "utf8"));
  db.exec("COMMIT;");
  db.close();
}

if (process.argv[1]?.endsWith("backup-d1.js")) {
  const outIdx = process.argv.indexOf("--out");
  if (outIdx < 0) throw new Error("usage: node scripts/backup-d1.js --out <dir>");
  const dir = process.argv[outIdx + 1];
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-") + "Z";

  const all = remote("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").map((r) => r.name);
  const main = all.filter((t) => !PERSONAL.includes(t));
  const personal = all.filter((t) => PERSONAL.includes(t));

  const files = {};
  const timings = {};
  const settled = {};
  const trailKeys = {};
  const prevIdx = process.argv.indexOf("--prev");
  let prev = null;
  try {
    if (prevIdx > 0) prev = JSON.parse(readFileSync(process.argv[prevIdx + 1], "utf8"));
  } catch (error) {
    console.log(`No usable previous manifest (${error.message}): counting every table in full.`);
  }
  const full = process.argv.includes("--full") || new Date().getUTCDay() === 0;
  for (const [name, tables] of [["ntx-history", main], ["alerts", personal]]) {
    if (!tables.length) continue;
    const sql = join(dir, `${name}-${stamp}.sql`);
    timings[name] = exportTables(tables, sql);
    console.log(`exported ${tables.length} table(s) to ${sql} in ${timings[name].toFixed(1)} s (the database was blocked for about that long)`);
    const scratch = join(dir, `.${name}.sqlite`);
    loadIntoScratch(sql, scratch);
    files[name] = { file: `${name}-${stamp}.sql`, tables, ...fingerprint(scratch) };
    // For tomorrow's incremental check (INCREMENTAL above), read from the dump:
    // rows at or before the settled point, and which trails the table holds.
    {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
      const sdb = new DatabaseSync(scratch, { readOnly: true });
      for (const t of INCREMENTAL.filter((x) => tables.includes(x))) {
        const maxKey = files[name].tables[t]?.maxKey;
        if (maxKey == null) continue;
        const key = maxKey - SETTLED_S;
        settled[t] = { key, rows: sdb.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE hour_ts <= ${key}`).get().n };
        trailKeys[t] = sdb.prepare(`SELECT DISTINCT trail_key FROM "${t}" ORDER BY trail_key`).all().map((r) => r.trail_key);
      }
      sdb.close();
    }
    rmSync(scratch, { force: true });
    if (files[name].integrity !== "ok") throw new Error(`${name}: integrity_check said ${files[name].integrity}`);
  }

  // Live counts, cut at the dump's own newest key so rows written after the
  // export do not count. One query per table: D1 allows only 5 UNION terms.
  const live = {};
  for (const f of Object.values(files)) {
    for (const [t, d] of Object.entries(f.tables)) {
      const inc = incrementalCount(t, d.maxKey, trailKeys[t] || [], prev, full);
      if (inc) {
        const rows = inc.base + remote(inc.sql)[0].n;
        if (rows === d.rows) { live[t] = { rows, counted: "incremental" }; continue; }
        console.log(`${t}: incremental count ${rows} vs dump ${d.rows}; counting in full`);
      }
      const k = KEYS[t];
      const where = k && d.maxKey != null ? ` WHERE ${k} <= ${sqlLit(d.maxKey)}` : "";
      live[t] = { rows: remote(`SELECT COUNT(*) AS n FROM "${t}"${where}`)[0].n, counted: "full" };
    }
  }

  const dumpAll = Object.assign({}, ...Object.values(files).map((f) => f.tables));
  const { problems, warnings } = compare(dumpAll, live);
  for (const [name, f] of Object.entries(files)) {
    const want = remote(`SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND tbl_name IN (${f.tables && Object.keys(f.tables).map(sqlLit).join(",")}) ORDER BY name`).map((r) => r.name);
    const missing = want.filter((i) => !f.indexes.includes(i));
    if (missing.length) problems.push(`${name}: indexes missing from the dump: ${missing.join(", ")}`);
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    database: DB,
    exportSeconds: timings,
    alertKeepDays: ALERT_KEEP_DAYS,
    files: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, { file: f.file, indexes: f.indexes, tables: f.tables }])),
    live,
    settled,
    warnings
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.table(Object.fromEntries(Object.entries(dumpAll).map(([t, d]) => [t, { dump: d.rows, live: live[t].rows, counted: live[t].counted, newest: d.maxKey ?? "" }])));
  for (const w of warnings) console.log(`WARNING (updated in place, can move during a backup): ${w}`);
  if (problems.length) {
    for (const p of problems) console.error(`MISMATCH: ${p}`);
    process.exit(1);
  }
  console.log("Dump matches the live database.");
}
