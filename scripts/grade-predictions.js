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

import { query } from "./build-episodes.js";
import { stormStarts, stormOf } from "./storms.js";
import { TRAILS } from "../public/trails.js";
import { DRYING_PARAMS } from "../public/drying-params.js";
import { isClosedStatus } from "../public/status-buckets.js";
import { eventTime, classifyClosure, RAIN_AFTER_CLOSE_H, WET_LOOKBACK_H } from "../closure-classify.js";

const HOUR = 3600, DAY = 86400;
const LEAD_BUCKETS = [["0-12 h", 0, 12], ["12-24 h", 12, 24], ["24-48 h", 24, 48], ["48 h+", 48, Infinity]];
const MATCH_H = 24;          // a close warning came true if the trail closed within this of the time it gave
const WARN_WINDOW_H = 72;    // ...and it was shown in this long before the closure
const LOOK_BACK_D = 30;      // read events and estimates this far before --since, for closures that began earlier

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const remote = process.argv.includes("--remote");
// Dates are local (America/Chicago) midnights; 06:00 UTC is close enough for a
// window measured in weeks.
const dayStart = (d) => Date.parse(`${d}T06:00:00Z`) / 1000;
const since = dayStart(arg("--since") || DRYING_PARAMS.fittedAt);
const until = arg("--until") ? dayStart(arg("--until")) : Math.floor(Date.now() / 1000);
if (!(since < until)) throw new Error(`nothing to grade: --since must be before --until (${arg("--since")} … ${arg("--until")})`);

const fmt = (t) => new Date(t * 1000).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
const day = (t) => new Date(t * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
const r1 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);
const median = (xs) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const meta = Object.fromEntries(TRAILS.map((t) => [t.key, t]));

// ---- Read the archive (read-only) ----
const from = since - LOOK_BACK_D * DAY;
console.log(`Grading ${day(since)} → ${day(until)}${arg("--since") ? "" : ` (since the last refit, ${DRYING_PARAMS.fittedAt})`}, ${arg("--db") ? `file ${arg("--db")}` : remote ? "REMOTE" : "local"} archive…`);
const logRows = query(`SELECT trail_key, made_at, basis, status, reopen_at, reopen_after, close_at, overdue FROM prediction_log WHERE made_at >= ${from} AND made_at < ${until} ORDER BY trail_key, made_at`, remote);
const events = query(`SELECT trail_key, prev_status, status, reported_ts, observed_at FROM status_events WHERE observed_at >= '${new Date(from * 1000).toISOString()}' ORDER BY trail_key, observed_at`, remote);
// rain_hourly is only keyed (trail_key, hour_ts), so this scans it — a few
// hundred thousand rows at most, well inside the free tier's daily reads.
const rain = query(`SELECT trail_key, hour_ts, rain_in FROM rain_hourly WHERE hour_ts >= ${from - WET_LOOKBACK_H * HOUR} AND hour_ts < ${until + RAIN_AFTER_CLOSE_H * HOUR}`, remote);
if (!rain.length) console.log("  (no rain_hourly rows in this window — storms cannot be found; rain_hourly began 2026-10-01)");

const rainBy = {};
for (const r of rain) (rainBy[r.trail_key] ||= []).push({ hour_ts: r.hour_ts, rain_obs_in: r.rain_in });
for (const rows of Object.values(rainBy)) rows.sort((a, b) => a.hour_ts - b.hour_ts);
const starts = stormStarts(rainBy);

const estimates = {};
for (const r of logRows) (estimates[r.trail_key] ||= []).push(r);

// Status as closed / open transitions per trail. A first sighting is not a
// transition: its start is unknown.
const timeline = {};
for (const e of events) {
  const list = (timeline[e.trail_key] ||= []);
  const closed = isClosedStatus(e.status);
  if (list.length && list[list.length - 1].closed === closed) continue;
  list.push({ t: eventTime(e), closed, known: e.prev_status !== null });
}
const inWindow = (t) => t >= since && t < until;

// ---- Storms ----
const stormEnd = (i) => (i + 1 < starts.length ? starts[i + 1] : until);
const stormsHere = starts.map((s, i) => i).filter((i) => starts[i] < until && stormEnd(i) > since);

// ---- Reopenings ----
const perClosure = [];
const byBucket = Object.fromEntries(LEAD_BUCKETS.map(([b]) => [b, []]));
const scheduled = [];
for (const [key, list] of Object.entries(timeline)) {
  list.forEach((ev, i) => {
    if (ev.closed || !inWindow(ev.t) || i === 0) return;
    const closedEv = list[i - 1];
    if (!closedEv.known) return; // closure began before we could see it
    const rows = (estimates[key] || []).filter((r) => r.made_at >= closedEv.t && r.made_at < ev.t);
    const sched = rows.filter((r) => r.basis === "scheduled" && r.reopen_at != null);
    if (sched.length) scheduled.push({ trail: key, reopened: fmt(ev.t), "last scheduled estimate off by h": r1((sched[sched.length - 1].reopen_at - ev.t) / HOUR) });
    const est = rows.filter((r) => r.basis !== "scheduled" && r.reopen_at != null && !r.overdue);
    const dry = rows.find((r) => r.overdue);
    for (const [b, lo, hi] of LEAD_BUCKETS) {
      const errs = est.filter((r) => { const lead = (ev.t - r.made_at) / HOUR; return lead >= lo && lead < hi; })
        .map((r) => (r.reopen_at - ev.t) / HOUR);
      if (errs.length) byBucket[b].push(median(errs));
    }
    if (!est.length && !dry && !sched.length && !rows.some((r) => r.reopen_after != null)) {
      perClosure.push({ trail: key, closed: fmt(closedEv.t), reopened: fmt(ev.t), "first est (err h @ lead h)": "no estimate shown", "last est err h": null, "'Due to reopen' ahead h": null });
      return;
    }
    const first = est[0], last = est[est.length - 1];
    perClosure.push({
      trail: key,
      closed: fmt(closedEv.t),
      reopened: fmt(ev.t),
      "first est (err h @ lead h)": first ? `${r1((first.reopen_at - ev.t) / HOUR)} @ ${r1((ev.t - first.made_at) / HOUR)}` : (rows.some((r) => r.reopen_after != null) ? "'after …' only" : "-"),
      "last est err h": last ? r1((last.reopen_at - ev.t) / HOUR) : null,
      "'Due to reopen' ahead h": dry ? r1((ev.t - dry.made_at) / HOUR) : null
    });
  });
}

// ---- Closures and their warnings ----
const closures = [];
for (const [key, list] of Object.entries(timeline)) {
  list.forEach((ev, i) => {
    if (!ev.closed || !ev.known || i === 0 || !inWindow(ev.t)) return;
    const category = classifyClosure(meta[key] || {}, ev.t, rainBy[key] || [], ev.t + (RAIN_AFTER_CLOSE_H + 1) * HOUR).category;
    const warns = (estimates[key] || []).filter((r) => r.close_at != null && r.made_at < ev.t && r.made_at >= ev.t - WARN_WINDOW_H * HOUR);
    const hit = warns.find((r) => Math.abs(r.close_at - ev.t) <= MATCH_H * HOUR);
    const nearest = warns.reduce((a, r) => (a == null || Math.abs(r.close_at - ev.t) < Math.abs(a) ? r.close_at - ev.t : a), null);
    closures.push({
      trail: key, t: ev.t, storm: stormOf(starts, ev.t), category,
      result: category !== "weather" ? `not graded (${category})`
        : hit ? `warned ${r1((ev.t - hit.made_at) / HOUR)} h ahead`
        : warns.length ? `warned, but ${r1(Math.abs(nearest) / HOUR)} h ${nearest < 0 ? "early" : "late"}`
        : "NO WARNING"
    });
  });
}
closures.sort((a, b) => a.t - b.t);

// ---- False alarms, per trail per storm ----
const warnedTrailStorms = new Map(); // "key|storm" → { key, storm, first, rows }
for (const [key, rows] of Object.entries(estimates)) {
  for (const r of rows) {
    if (r.close_at == null || !inWindow(r.made_at)) continue;
    const storm = stormOf(starts, r.close_at);
    const id = `${key}|${storm}`;
    if (!warnedTrailStorms.has(id)) warnedTrailStorms.set(id, { key, storm, first: r.made_at, rows: 0 });
    warnedTrailStorms.get(id).rows++;
  }
}
const closedIn = (key, storm) => (timeline[key] || []).some((x) => x.closed && x.known && stormOf(starts, x.t) === storm);
const falseAlarms = [...warnedTrailStorms.values()].filter((w) => !closedIn(w.key, w.storm));

// ---- Report ----
// A storm that began before the window is listed only if something in the
// window belongs to it (its aftermath runs until the next storm starts).
const stormsShown = stormsHere.filter((i) => starts[i] >= since
  || closures.some((c) => c.storm === i) || falseAlarms.some((f) => f.storm === i));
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
