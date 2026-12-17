// Is the model getting more accurate, staying the same, or getting worse?
// Grades every storm since the prediction log began (2026-10-25), one row per
// storm, with the same rules as the weekly report (scripts/grading.js), and
// tags each storm with the model version that was live when it began.
// Read-only.
//
//   node scripts/accuracy-scoreboard.js --remote          # print it (~120k D1 reads)
//   node scripts/accuracy-scoreboard.js --db <file>       # same, from a restored backup (0 reads)
//   node scripts/accuracy-scoreboard.js --remote --write  # ...and regenerate ACCURACY.md
//
// Why per storm and not per week: storms are the independent unit (every trail
// sees the same storm), and a week without rain has nothing to grade. Why the
// live log and not the fit's practice test: the log is what riders actually saw,
// made from the forecast the model really had. The practice tests are listed
// too, but they use observed weather after the closure, so they flatter.
//
// Read the trend across several storms, never from one: a storm's numbers swing
// with how hard and how evenly it rained, which the model does not control.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { query, copyEndsAt } from "./build-episodes.js";
import { TRAILS } from "../public/trails.js";
import { RAIN_AFTER_CLOSE_H, WET_LOOKBACK_H } from "../closure-classify.js";
import { gradeWindow, warnedInTime, LEAD_BUCKETS, HOUR, DAY, median, r1 } from "./grading.js";

const remote = process.argv.includes("--remote");
const write = process.argv.includes("--write");
const meta = Object.fromEntries(TRAILS.map((t) => [t.key, t]));
const day = (t) => new Date(t * 1000).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric" });
const iso = (t) => new Date(t * 1000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });

// ---- Model versions, from git: every commit that changed the fitted params ----
const git = (...a) => execFileSync("git", a, { encoding: "utf8" });
const versions = git("log", "--format=%H %ct %s", "--", "public/drying-params.js").trim().split("\n").reverse().map((line, i) => {
  const [hash, ct, ...subj] = line.split(" ");
  const src = git("show", `${hash}:public/drying-params.js`);
  const num = (k) => { const m = src.match(new RegExp(`"${k}": *(-?[0-9.]+)`)); return m ? +m[1] : null; };
  return {
    id: `M${i + 1}`, hash: hash.slice(0, 7), at: +ct, subject: subj.join(" "),
    fittedAt: src.match(/"fittedAt": *"([0-9-]+)"/)?.[1] ?? "?",
    episodes: num("episodes"), bandHours: num("bandHours"),
    practiceMae: num("reopenMae"), practicePrevMae: num("reopenMaeLiveToday")
  };
});
const liveAt = (t) => [...versions].reverse().find((v) => v.at <= t) ?? null;

// ---- Read the archive once ----
const first = query("SELECT MIN(made_at) AS t FROM prediction_log", remote)[0]?.t;
if (!first) throw new Error("prediction_log is empty");
const since = first, until = Math.floor(Date.now() / 1000);
const copyEnd = copyEndsAt();
if (copyEnd) console.error(`Backup copy: its data ends ${copyEnd}. Anything later is scored next time.`);
console.error(`Scoring storms from ${iso(since)} (prediction log start) to now, ${process.argv.includes("--db") ? "restored file" : remote ? "REMOTE" : "local"} archive…`);
const logRows = query(`SELECT trail_key, made_at, basis, status, reopen_at, reopen_after, close_at, overdue FROM prediction_log ORDER BY trail_key, made_at`, remote);
const events = query(`SELECT trail_key, prev_status, status, reported_ts, observed_at FROM status_events ORDER BY trail_key, observed_at`, remote);
const rainRows = query(`SELECT trail_key, hour_ts, rain_in FROM rain_hourly WHERE hour_ts >= ${since - WET_LOOKBACK_H * HOUR} AND hour_ts < ${until + RAIN_AFTER_CLOSE_H * HOUR}`, remote);

const g = gradeWindow({ logRows, events, rainRows, since, until, meta });

// ---- One row per storm that began after the log did ----
const fmtErr = (xs) => (xs.length ? `${r1(median(xs.map(Math.abs)))} (${xs.length})` : "–");
const stormIds = g.stormsShown.filter((i) => g.starts[i] >= since);
const perStorm = stormIds.map((i) => {
  const s = g.starts[i], e = Math.min(g.stormEnd(i), s + 3 * DAY);
  const totals = Object.values(g.rainBy).map((rows) => rows.filter((r) => r.hour_ts >= s && r.hour_ts < e).reduce((a, r) => a + (r.rain_obs_in || 0), 0));
  const graded = g.closures.filter((c) => c.storm === i && c.category === "weather");
  const warned = graded.filter(warnedInTime);
  const reopen = g.reopenings.filter((r) => r.storm === i);
  const stillShut = graded.filter((c) => !g.reopenings.some((r) => r.trail === c.trail && r.closedT === c.t)).length;
  const alarms = g.falseAlarms.filter((f) => f.storm === i).length;
  const warnedTrails = [...g.warnedTrailStorms.values()].filter((w) => w.storm === i).length;
  const bucket = (b) => reopen.filter((r) => b in r.bucketErr).map((r) => r.bucketErr[b]);
  return {
    storm: i, start: s, model: liveAt(s),
    maxRain: Math.round(Math.max(0, ...totals) * 100) / 100,
    wetTrails: totals.filter((x) => x >= 0.1).length,
    closures: graded.length, warned: warned.length,
    aheadH: r1(median(warned.map((c) => c.aheadH))),
    falseAlarms: alarms, warnedTrails,
    buckets: Object.fromEntries(LEAD_BUCKETS.map(([b]) => [b, bucket(b)])),
    stillShut
  };
});

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");
const stormRow = (p) => ({
  storm: day(p.start),
  model: p.model ? `${p.model.id} (${p.model.fittedAt})` : "none",
  "max rain in": p.maxRain,
  "rain closures": p.closures,
  "warned in time": p.closures ? `${p.warned}/${p.closures} ${pct(p.warned, p.closures)}` : "–",
  "median h ahead": p.aheadH ?? "–",
  "false alarms": p.warnedTrails ? `${p.falseAlarms}/${p.warnedTrails} ${pct(p.falseAlarms, p.warnedTrails)}` : "–",
  ...Object.fromEntries(LEAD_BUCKETS.map(([b]) => [`reopen |err| ${b}`, fmtErr(p.buckets[b])])),
  "still closed": p.stillShut
});

// ---- Pooled per model version (only versions that saw a storm) ----
const perModel = versions.map((v) => {
  const ps = perStorm.filter((p) => p.model?.id === v.id);
  if (!ps.length) return null;
  const sum = (k) => ps.reduce((a, p) => a + p[k], 0);
  const pool = (b) => ps.flatMap((p) => p.buckets[b]);
  return {
    model: `${v.id} (${v.fittedAt})`,
    storms: ps.length,
    "rain closures": sum("closures"),
    "warned in time": `${sum("warned")}/${sum("closures")} ${pct(sum("warned"), sum("closures"))}`,
    "false alarms": `${sum("falseAlarms")}/${sum("warnedTrails")} ${pct(sum("falseAlarms"), sum("warnedTrails"))}`,
    ...Object.fromEntries(LEAD_BUCKETS.map(([b]) => [`reopen |err| ${b}`, fmtErr(pool(b))]))
  };
}).filter(Boolean);

const refitRow = (v) => ({
  model: v.id, commit: v.hash, "fitted": v.fittedAt, closures: v.episodes ?? "–", "band ±h": v.bandHours ?? "–",
  "practice test |err| h (new vs before)": v.practiceMae != null ? `${v.practiceMae} vs ${v.practicePrevMae}` : "not recorded",
  change: v.subject
});

console.log("\n=== PER STORM (live predictions as shown on the site) ===");
console.table(perStorm.map(stormRow));
console.log("still closed = rain closures from that storm not yet reopened; its reopening numbers can still change.");
console.log("reopen |err| = median of each closure's median |error| in that lead bucket, hours (number of closures).");
console.log("\n=== PER MODEL VERSION (storms pooled) ===");
console.table(perModel);
console.log("\n=== REFITS (practice test = hidden-storm error on observed weather; flatters) ===");
console.table(versions.map(refitRow));

if (write) {
  const md = (rows) => {
    if (!rows.length) return "_none yet_\n";
    const cols = Object.keys(rows[0]);
    const esc = (x) => String(x ?? "").replace(/\|/g, "\\|");
    return [`| ${cols.map(esc).join(" | ")} |`, `| ${cols.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${cols.map((c) => esc(r[c])).join(" | ")} |`)].join("\n") + "\n";
  };
  writeFileSync("ACCURACY.md", `# Prediction accuracy over time

GENERATED by \`node scripts/accuracy-scoreboard.js --write\` on ${iso(until)}${copyEnd ? `, from the daily backup (data to ${copyEnd.slice(0, 16).replace("T", " ")} UTC)` : ""} — do not edit.
Re-run it in the weekly review, after the grade and any refit.

Graded with the same rules as the weekly report (\`scripts/grading.js\`; the rules are written out in the
header of \`scripts/grade-predictions.js\`), over everything the site showed since the prediction log began
on ${iso(since)}. **Read the trend across several storms, not one:** a storm's numbers swing with how hard
and how evenly it rained.

- **warned in time**: rain closures the site warned about, within 72 h before and 24 h of when it happened. Higher is better.
- **false alarms**: trails warned about a storm they did not close in, out of all trails warned for that storm. Lower is better.
- **reopen |err|**: how far off the reopening estimate was, in hours, by how long before the real reopening it was shown
  (median per closure, then median across closures; number of closures in brackets). Lower is better.
- **model**: the fitted version live when the storm began (from the git history of \`public/drying-params.js\`).
  A storm that spans a refit is credited to the model live at its start.

## Per storm

${md(perStorm.map(stormRow))}
**still closed**: rain closures from that storm that have not reopened yet, so its reopening numbers can still change.

## Per model version (storms pooled)

${md(perModel)}
## Refits

The practice test hides one storm, fits on the rest and predicts it, on observed weather — so it flatters
compared with the live numbers above. It was first recorded on 2026-12-09.

${md(versions.map(refitRow))}`);
  console.error("wrote ACCURACY.md");
}
