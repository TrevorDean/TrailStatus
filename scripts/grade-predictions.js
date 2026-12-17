// Grades the live predictions — what the site actually showed, from
// prediction_log — against what the stewards actually did, from status_events.
// Read-only. The weekly review in one command, and it works just as well six
// weeks late: by default it grades everything since the model was last refitted.
//
//   node scripts/grade-predictions.js --remote                      # since the last refit
//   node scripts/grade-predictions.js --remote --since 2026-11-01   # any start date
//   node scripts/grade-predictions.js --remote --since 2026-11-01 --until 2026-12-01
//
// Nothing here is lost by waiting: prediction_log and status_events keep every
// row, so a late review sees exactly what an on-time one would have.
//
// THE GRADING RULES (Features #6 in private/TODO.md — defaults set 2026-12-09,
// change them here, and only here):
//
//  - "Open" means rideable: Caution and the Ideal/Dry vocabulary count as open
//    (isClosedStatus(), the site's own line).
//  - REOPENINGS. Every weather-estimate row shown during a closure counts,
//    bucketed by lead time (how long before the real reopening it was shown):
//    0–12 h, 12–24 h, 24–48 h, 48 h+. Each closure contributes ONE number per
//    bucket — the median of its rows — so a closure shown 100 times does not
//    outvote one shown 10 times. Negative = predicted too early.
//    "Due to reopen" rows (overdue; "Should be dry" before 2026-12-12) are not reopening estimates ("now + 1 h"),
//    so they are left out of the error and reported as how far AHEAD of the real
//    reopening the note first appeared. Scheduled reopenings are graded apart.
//  - CLOSE WARNINGS. A closure was warned if, in the WARN_WINDOW_H before it, the
//    site said it would close within MATCH_H of when it did. Only rain closures
//    are graded (the same classifier the model uses); scheduled, known-event and
//    unexplained closures are listed, not counted as misses.
//  - FALSE ALARMS are counted per trail per STORM (scripts/storms.js), not per
//    hourly row: a trail warned about a storm it did not close in is one false
//    alarm, however many hours the warning showed.
//  - "Likely muddy" notes are not logged (there is no steward decision to grade
//    them against), so they are not graded here.
//
// Storms are the independent unit — every trail sees the same storm — so read
// the counts per storm, not as 58 separate trials.

import { query, copyEndsAt } from "./build-episodes.js";
import { TRAILS } from "../public/trails.js";
import { DRYING_PARAMS } from "../public/drying-params.js";
import { RAIN_AFTER_CLOSE_H, WET_LOOKBACK_H } from "../closure-classify.js";
import { gradeWindow, warnedInTime, LEAD_BUCKETS, HOUR, DAY, median, r1, fmt } from "./grading.js";

// The rules themselves (lead buckets, MATCH_H, WARN_WINDOW_H) live in
// scripts/grading.js, shared with accuracy-scoreboard.js.
const LOOK_BACK_D = 30;      // read events and estimates this far before --since, for closures that began earlier

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const remote = process.argv.includes("--remote");
// Dates are local (America/Chicago) midnights; 06:00 UTC is close enough for a
// window measured in weeks.
const dayStart = (d) => Date.parse(`${d}T06:00:00Z`) / 1000;
const since = dayStart(arg("--since") || DRYING_PARAMS.fittedAt);
const until = arg("--until") ? dayStart(arg("--until")) : Math.floor(Date.now() / 1000);
if (!(since < until)) throw new Error(`nothing to grade: --since must be before --until (${arg("--since")} … ${arg("--until")})`);

const day = (t) => new Date(t * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const meta = Object.fromEntries(TRAILS.map((t) => [t.key, t]));

// ---- Read the archive (read-only) ----
const from = since - LOOK_BACK_D * DAY;
console.log(`Grading ${day(since)} → ${day(until)}${arg("--since") ? "" : ` (since the last refit, ${DRYING_PARAMS.fittedAt})`}, ${arg("--db") ? `file ${arg("--db")}` : remote ? "REMOTE" : "local"} archive…`);
const copyEnd = copyEndsAt();
if (copyEnd) console.error(`Backup copy: its data ends ${copyEnd}. Anything later is graded next time (the next grade starts at the refit's data date, not after it).`);
const logRows = query(`SELECT trail_key, made_at, basis, status, reopen_at, reopen_after, close_at, overdue FROM prediction_log WHERE made_at >= ${from} AND made_at < ${until} ORDER BY trail_key, made_at`, remote);
const events = query(`SELECT trail_key, prev_status, status, reported_ts, observed_at FROM status_events WHERE observed_at >= '${new Date(from * 1000).toISOString()}' ORDER BY trail_key, observed_at`, remote);
// rain_hourly is only keyed (trail_key, hour_ts), so this scans it — a few
// hundred thousand rows at most, well inside the free tier's daily reads.
const rain = query(`SELECT trail_key, hour_ts, rain_in FROM rain_hourly WHERE hour_ts >= ${from - WET_LOOKBACK_H * HOUR} AND hour_ts < ${until + RAIN_AFTER_CLOSE_H * HOUR}`, remote);
if (!rain.length) console.log("  (no rain_hourly rows in this window — storms cannot be found; rain_hourly began 2026-10-01)");

const { rainBy, starts, stormEnd, stormsShown, perClosure, byBucket, scheduled, closures, warnedTrailStorms, falseAlarms } =
  gradeWindow({ logRows, events, rainRows: rain, since, until, meta });

// ---- Report ----
console.log(`\n${logRows.length} estimate rows, ${events.length} status events, ${stormsShown.length} storm(s) in the window.`);

console.log("\n=== STORMS ===");
console.table(stormsShown.map((i) => {
  const s = starts[i], e = Math.min(stormEnd(i), s + 3 * DAY);
  const totals = Object.values(rainBy).map((rows) => rows.filter((r) => r.hour_ts >= s && r.hour_ts < e).reduce((a, r) => a + (r.rain_obs_in || 0), 0));
  const cl = closures.filter((c) => c.storm === i);
  return {
    began: fmt(s),
    "max rain in": Math.round(Math.max(0, ...totals) * 100) / 100,
    "trails ≥0.1 in": totals.filter((x) => x >= 0.1).length,
    "rain closures": cl.filter((c) => c.category === "weather").length,
    "warned in time": cl.filter((c) => c.result.startsWith("warned ") && !c.result.includes("but")).length,
    "false alarms": falseAlarms.filter((f) => f.storm === i).length
  };
}));

console.log("\n=== REOPENINGS: error by lead time (h; negative = predicted too early; one value per closure) ===");
console.table(LEAD_BUCKETS.map(([b]) => {
  const a = byBucket[b];
  return { lead: b, closures: a.length, "median err": r1(median(a)), "median |err|": r1(median(a.map(Math.abs))), "too early": `${a.filter((x) => x < 0).length}/${a.length}` };
}));
const dryLeads = perClosure.map((p) => p["'Due to reopen' ahead h"]).filter((x) => x != null);
if (dryLeads.length) console.log(`"Due to reopen" (was "Should be dry") first appeared a median ${r1(median(dryLeads))} h before the real reopening (${dryLeads.length} closures, max ${Math.max(...dryLeads)} h).`);
console.table(perClosure.sort((a, b) => a.trail.localeCompare(b.trail)));
if (scheduled.length) { console.log("Scheduled reopenings:"); console.table(scheduled); }

console.log("\n=== CLOSURES: were they warned? ===");
console.table(closures.map((c) => ({ trail: c.trail, closed: fmt(c.t), result: c.result })));
const graded = closures.filter((c) => c.category === "weather");
const warnedOk = graded.filter((c) => c.result.startsWith("warned ") && !c.result.includes("but"));
console.log(`Rain closures warned in time: ${warnedOk.length}/${graded.length}` +
  (graded.length ? `  (median ${r1(median(warnedOk.map((c) => +c.result.split(" ")[1])))} h ahead)` : ""));

console.log("\n=== FALSE ALARMS (trail warned about a storm it did not close in) ===");
console.log(`${falseAlarms.length} of ${warnedTrailStorms.size} warned trail-storms`);
if (falseAlarms.length) console.table(falseAlarms.map((f) => ({ trail: f.key, storm: f.storm >= 0 ? fmt(starts[f.storm]) : "before the first storm", "first shown": fmt(f.first), "hourly rows": f.rows })));
const neverWarned = falseAlarms.filter((f) => (DRYING_PARAMS.neverCloses || []).includes(f.key));
if (neverWarned.length) console.log(`  NOTE: ${neverWarned.length} of these are on the never-closes list — warnings from before it existed, or a bug.`);

// ---- What to do next ----
const rainClosuresAfterFit = closures.filter((c) => c.category === "weather" && c.t >= dayStart(DRYING_PARAMS.fittedAt));
console.log("\n=== NEXT ===");
if (rainClosuresAfterFit.length) {
  const keep = DRYING_PARAMS.close !== DRYING_PARAMS.closeFitted && DRYING_PARAMS.closeFitted != null ? ` --close ${DRYING_PARAMS.close}` : "";
  console.log(`${rainClosuresAfterFit.length} rain closure(s) since the last refit (${DRYING_PARAMS.fittedAt}). Refit, then commit, push and deploy:`);
  console.log(`  node scripts/fit-drying-model.js --remote --write${keep}`);
  console.log("The refit always reads the WHOLE archive, so every storm since the last one is included, however late it runs.");
} else {
  console.log(`No rain closures since the last refit (${DRYING_PARAMS.fittedAt}) — nothing new to fit.`);
}
