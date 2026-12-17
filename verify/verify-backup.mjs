// The backup's pure parts: which releases the prune keeps, when the alert-email
// file is dropped, and how a dump is judged against the live database.
// No network, no D1, no gh. Exits non-zero on failure.
import { keepSet, stripAlerts, KEEP_DAILY } from "../scripts/backup-prune.js";
import { compare, fingerprint, ALERT_KEEP_DAYS, incrementalCount, SETTLED_S } from "../scripts/backup-d1.js";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}: ${name}${ok ? "" : ` — got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const day = (d) => `backup-${d}`;
const dates = (from, n) => Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10));

console.log("=== prune: what is kept ===");
{
  const today = "2026-12-31";
  const tags = dates("2025-11-01", 426).map(day); // daily for 14 months, through today
  const keep = keepSet(tags, today);
  check("every backup of the last 14 days", dates("2026-12-18", KEEP_DAILY).every((d) => keep.has(day(d))), true);
  check("the day before that goes, unless it opens a week or month", keep.has(day("2026-12-16")), false);
  check("first backup of each recent week is kept (Mon 2026-11-23)", keep.has(day("2026-11-23")), true);
  check("...but not mid-week (Wed 2026-11-25)", keep.has(day("2026-11-25")), false);
  check("first of each month for a year (2026-01-01)", keep.has(day("2026-01-01")), true);
  check("...and older than a year goes (2025-11-01)", keep.has(day("2025-11-01")), false);
  check("about 34 releases kept", keep.size >= 30 && keep.size <= 36, true);
  check("a tag that is not a backup is never deleted", keepSet(["v1", day("2020-01-01")], today).has("v1"), true);

  const gap = keepSet([day("2026-06-02"), day("2026-06-03")], today);
  check("a missed run on the 1st: the month's first backup is still kept", gap.has(day("2026-06-02")), true);
  check("one backup only, ever: kept", keepSet([day("2026-12-31")], today).size, 1);
}

console.log("\n=== prune: alert emails leave within 14 days ===");
{
  const today = "2026-12-31";
  const s = stripAlerts([day("2026-12-31"), day("2026-12-18"), day("2026-12-17"), day("2026-06-01"), "v1"], today);
  check(`alerts file kept on backups younger than ${ALERT_KEEP_DAYS} days`, s.includes(day("2026-12-18")), false);
  check("...and removed from day 14 on, including monthly keepers", [s.includes(day("2026-12-17")), s.includes(day("2026-06-01"))], [true, true]);
  check("non-backup tags untouched", s.includes("v1"), false);
}

console.log("\n=== compare: dump vs live ===");
{
  const ok = compare({ status_events: { rows: 5 }, trail_state: { rows: 58 } }, { status_events: { rows: 5 }, trail_state: { rows: 58 } });
  check("identical: no problems, no warnings", [ok.problems.length, ok.warnings.length], [0, 0]);
  const short = compare({ status_events: { rows: 4 } }, { status_events: { rows: 5 } });
  check("an append-only table short a row is a FAILURE", short.problems.length, 1);
  const moved = compare({ trail_state: { rows: 57 } }, { trail_state: { rows: 58 } });
  check("an in-place table that moved is only a warning", [moved.problems.length, moved.warnings.length], [0, 1]);
  check("a live table missing from the dump is a failure", compare({}, { rain_hourly: { rows: 1 } }).problems.length, 1);
}

console.log("\n=== fingerprint of a SQLite file ===");
{
  const dir = mkdtempSync(join(tmpdir(), "bk-"));
  const file = join(dir, "t.sqlite");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE status_events (id INTEGER PRIMARY KEY, observed_at TEXT);
           INSERT INTO status_events VALUES (1,'2026-12-01T00:00:00Z'),(2,'2026-12-02T00:00:00Z');
           CREATE TABLE trail_state (trail_key TEXT PRIMARY KEY); INSERT INTO trail_state VALUES ('a');`);
  db.close();
  const f = fingerprint(file);
  check("integrity ok", f.integrity, "ok");
  check("append-only table: rows and newest key", f.tables.status_events, { rows: 2, maxKey: "2026-12-02T00:00:00Z" });
  check("in-place table: rows only", f.tables.trail_state, { rows: 1 });
  check("explicit indexes listed, automatic ones not", f.indexes, []);
  rmSync(dir, { recursive: true, force: true });
}

console.log("\n=== incremental live count for the big tables ===");
{
  const prev = { settled: { weather_hourly: { key: 1000, rows: 500 } } };
  const inc = incrementalCount("weather_hourly", 5000, ["a", "b'c"], prev, false);
  check("counts only rows after yesterday's settled point, by primary key",
    inc?.sql, `SELECT COUNT(*) AS n FROM "weather_hourly" WHERE trail_key IN ('a','b''c') AND hour_ts > 1000 AND hour_ts <= 5000`);
  check("adds yesterday's settled count", inc?.base, 500);
  check("full count on Sundays / --full", incrementalCount("weather_hourly", 5000, ["a"], prev, true), null);
  check("full count with no previous manifest", incrementalCount("weather_hourly", 5000, ["a"], null, false), null);
  check("full count when yesterday had no settled point for the table", incrementalCount("rain_hourly", 5000, ["a"], prev, false), null);
  check("full count for a small table", incrementalCount("status_events", 5000, ["a"], { settled: { status_events: { key: 1, rows: 1 } } }, false), null);
  check("full count when the settled point is not behind the dump", incrementalCount("weather_hourly", 1000, ["a"], prev, false), null);
  check("settled margin covers the 48 h catch-up and 46 h rain fill", SETTLED_S >= 48 * 3600, true);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
