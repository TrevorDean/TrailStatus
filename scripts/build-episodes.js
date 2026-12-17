// Derives the training table: one row per closure episode, weather joined.
//
// This is the artifact to actually stare at — not weather_hourly, not
// status_events, but the join of the two that answers "the trail took N hours to
// reopen after M inches of rain, on this soil, in this month". It writes nothing
// to D1; it is a read-only view built fresh each time, so re-deriving after a
// definition changes costs nothing and leaves no stale copy behind.
//
//   node scripts/build-episodes.js              # local D1
//   node scripts/build-episodes.js --remote     # the real archive
//   node scripts/build-episodes.js --remote --csv > episodes.csv
//
// Reads through `wrangler d1 execute`, so it needs no CLOUDFLARE_API_TOKEN —
// wrangler's own OAuth session covers it.

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { TRAILS } from "../public/trails.js";
import { isClosedStatus } from "../public/status-buckets.js";
import {
  classifyClosure,
  localDow,
  knownNonWeather,
  observedRain,
  scheduledOverlap,
  REOPEN_GRACE,
  eventTime,
  mergeRain
} from "../closure-classify.js";

// Re-exported because both definitions moved out from under this file — the
// reopening alerts in the Worker need them and cannot import a module that pulls
// in node:child_process. verify/verify-weather-history.mjs imports
// scheduledOverlap from here, and the point of the move was to stop these
// definitions existing twice, not to relocate the second copy.
export { isClosedStatus, scheduledOverlap, REOPEN_GRACE, mergeRain };

const DB = "ntx-history";
const HOUR = 3600;

// `--db <file.sqlite>` on any script that reads through query() (this one,
// fit-drying-model.js, grade-predictions.js) reads a plain SQLite file instead
// of D1 — a restored backup, for scripts/verify-backup.sh. Read-only, and it
// costs nothing against the D1 quota. It wins over --remote.
const dbArg = process.argv.indexOf("--db");
let localDb = null;
// When a --db copy's data ends: its newest heartbeat (one row, by primary key).
// A copy restored from the daily backup stops at its 09:02 UTC export, and a
// report read from it should say so.
export function copyEndsAt() {
  if (dbArg < 0) return null;
  return query("SELECT ran_at FROM scrape_runs ORDER BY id DESC LIMIT 1")[0]?.ran_at ?? null;
}

export function query(sql, remote) {
  if (dbArg > 0) {
    if (!localDb) {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
      localDb = new DatabaseSync(process.argv[dbArg + 1], { readOnly: true });
    }
    return localDb.prepare(sql).all().map((r) => ({ ...r }));
  }
  const args = ["wrangler", "d1", "execute", DB, "--json", `--command=${sql}`];
  if (remote) args.push("--remote");
  const out = execFileSync("npx", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(out.slice(out.indexOf("[")))[0].results || [];
}

// Weekday, wetness thresholds, known-cause lookup and the whole at-closure-time
// classification live in ../closure-classify.js, imported above. They are NOT
// redefined here on purpose: a live predictor and this labeller must agree about
// what counts as a weather closure, or the model is fitted on one definition and
// used under another.
// A closure with no weather behind it did not happen for weather reasons, and
// must not teach the model that trails close out of a clear sky. Mineola was
// shut on 2026-09-04 for a CONCERT; Big Cedar shuts on a schedule. Neither is a
// drying event, and both were invisible in the data until someone said so.
//
// Two signals, not one, and the second is the important one. Judging by rainfall
// alone would be wrong here: rain comes from MRMS radar (NBM for missed hours;
// the HRRR model before 2026-10-01) while soil moisture comes from ICON, and on 2026-09-03 at
// Mineola HRRR and ICON disagreed 27-fold (0.03 in vs 0.80 in). A rain-only rule would therefore also discard REAL rain closures
// that HRRR happened to miss — the opposite error, and a much more expensive one
// because those are the rows the model actually needs.
//
// So a closure is only called weatherless when BOTH agree nothing happened: no
// meaningful rain AND no rise in soil moisture. If rainfall says nothing but the
// ground got wetter, that is a disagreement to investigate, not a closure to
// throw away.
function sum(rows, field, from, to) {
  return rows.reduce((acc, r) => (r.hour_ts >= from && r.hour_ts < to ? acc + (r[field] || 0) : acc), 0);
}

function sumRain(rows, from, to) {
  return rows.reduce((acc, r) => (r.hour_ts >= from && r.hour_ts < to ? acc + observedRain(r) : acc), 0);
}

// Everything a fit needs from D1, in one place: status events, and the hourly
// weather rows per trail with observed rain merged on. Exported so
// scripts/fit-drying-model.js reads the archive exactly the way this does.
export function loadArchive(remote) {
  const events = query(
    "SELECT trail_key, prev_status, status, reported_ts, observed_at FROM status_events ORDER BY trail_key, observed_at",
    remote
  );
  const weather = query(
    "SELECT trail_key, hour_ts, precip_in, et0_in, soil_moist_0_1, temp_f FROM weather_hourly ORDER BY trail_key, hour_ts",
    remote
  );
  mergeRain(weather, query("SELECT trail_key, hour_ts, rain_in, source FROM rain_hourly", remote));

  const byTrailWeather = {};
  for (const w of weather) (byTrailWeather[w.trail_key] ||= []).push(w);
  return { events, weather, byTrailWeather };
}

// One row per completed closure. Pure: no D1, so a fit can re-derive at will.
export function deriveEpisodes(events, byTrailWeather) {
  const meta = Object.fromEntries(TRAILS.map((t) => [t.key, t]));
  const episodes = [];

  const byTrail = {};
  for (const e of events) (byTrail[e.trail_key] ||= []).push(e);

  for (const [key, list] of Object.entries(byTrail)) {
    let closedAt = null;
    for (const e of list) {
      const closed = isClosedStatus(e.status);
      // A first observation (prev_status NULL) that is already closed opens an
      // episode with an UNKNOWN start — the trail had been closed for some time
      // before the archive existed. Those are marked, not silently timed from
      // the moment we happened to start watching.
      if (closed && closedAt === null) {
        closedAt = { ts: eventTime(e), seeded: e.prev_status === null };
      } else if (!closed && closedAt !== null) {
        const openedTs = eventTime(e);
        const w = byTrailWeather[key] || [];
        const t = meta[key] || {};
        // Classified with ONLY what was knowable when it closed — openedTs is
        // deliberately withheld, because a live predictor will not have it.
        const cls = classifyClosure(t, closedAt.ts, w, openedTs);
        const known = knownNonWeather(t, closedAt.ts);
        episodes.push({
          trail_key: key,
          closed_ts: closedAt.ts,
          opened_ts: openedTs,
          org: t.lta || "",
          hyd_group: t.hydGroup || "",
          soil_series: t.soilSeries || "",
          closed_at: new Date(closedAt.ts * 1000).toISOString(),
          opened_at: new Date(openedTs * 1000).toISOString(),
          // A seeded episode's duration is a LOWER BOUND, never a duration.
          // Averaging it in with real ones biases every fit downward.
          start_known: closedAt.seeded ? 0 : 1,
          hours_closed: +((openedTs - closedAt.ts) / HOUR).toFixed(2),
          rain_72h_before: cls.rain_72h,
          // "mrms" | "nbm" | "hrrr" | "mixed" | "none" — whether that rain was
          // seen by radar or only modelled. Episodes before 2026-10-01 are "hrrr".
          rain_source: cls.rain_source,
          rain_during: +sumRain(w, closedAt.ts, openedTs).toFixed(3),
          et0_during: +sum(w, "et0_in", closedAt.ts, openedTs).toFixed(3),
          soil_moist_at_open: w.find((x) => x.hour_ts >= openedTs - HOUR)?.soil_moist_0_1 ?? null,
          // 1 = every hour of this closure fell on a scheduled-closure day, so
          // the schedule alone explains it. Exclude these before fitting.
          scheduled: scheduledOverlap(t, closedAt.ts, openedTs),
          soil_rise_before: cls.soil_rise,
          known_cause: known,
          // The classifier's verdict, and the gate on the whole exercise:
          // "weather" | "scheduled" | "known-non-weather" | "stale" | "unexplained".
          category: cls.category,
          // Only these are drying events. Fit on nothing else.
          usable: (cls.predictable && !scheduledOverlap(t, closedAt.ts, openedTs)) ? 1 : 0,
          model_disagreement: cls.disputed ? 1 : 0,
          // When the ground last got WET, not when the steward flipped the sign.
          // If it rained again mid-closure the drying clock restarted, and this
          // is the anchor a drying curve must actually be measured from.
          wetted_at: cls.wetted_at ? new Date(cls.wetted_at * 1000).toISOString() : null,
          hours_drying: cls.wetted_at ? +((openedTs - cls.wetted_at) / HOUR).toFixed(2) : null,
          month: new Date(openedTs * 1000).getUTCMonth() + 1,
          closed_dow_local: localDow(closedAt.ts),
          opened_dow_local: localDow(openedTs),
          opened_hour_local: Number(new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Chicago", hour: "2-digit", hour12: false
          }).format(new Date(openedTs * 1000)))
        });
        closedAt = null;
      }
    }
  }

  episodes.sort((a, b) => a.opened_at.localeCompare(b.opened_at));
  return episodes;
}

// Guarded so verify/ can import scheduledOverlap() without the module shelling
// out to wrangler on import.
const isMain = process.argv[1] && process.argv[1].endsWith("build-episodes.js");

(async () => {
  if (!isMain) return;
  const remote = process.argv.includes("--remote");
  const csv = process.argv.includes("--csv");

  const { events, weather, byTrailWeather } = loadArchive(remote);
  const episodes = deriveEpisodes(events, byTrailWeather);

  if (csv) {
    if (episodes.length === 0) return;
    const cols = Object.keys(episodes[0]);
    console.log(cols.join(","));
    for (const e of episodes) console.log(cols.map((c) => JSON.stringify(e[c] ?? "")).join(","));
    return;
  }

  console.log(`${events.length} status events, ${weather.length} weather hours`);
  const scheduled = episodes.filter((e) => e.scheduled).length;
  const byCategory = {};
  for (const e of episodes) byCategory[e.category] = (byCategory[e.category] || 0) + 1;
  const disputed = episodes.filter((e) => e.model_disagreement).length;
  const usable = episodes.filter((e) => e.usable).length;
  console.log(`${episodes.length} closure episode(s), ${episodes.filter((e) => e.start_known).length} with a known start`);
  for (const [cat, n] of Object.entries(byCategory).sort()) {
    console.log(`  ${String(n).padStart(3)} ${cat}${cat === "weather" ? "" : "  (not predictable — no drying curve applies)"}`);
  }
  console.log(`  ${String(scheduled).padStart(3)} also match a standing schedule`);
  console.log(`  ${String(disputed).padStart(3)} where rainfall and soil moisture DISAGREE (investigate)`);
  console.log(`\n  ${usable} USABLE as drying events\n`);
  if (episodes.length === 0) {
    console.log("No completed closures yet — a trail must go closed AND reopen to make an episode.");
    return;
  }
  console.table(episodes.map((e) => ({
    trail: e.trail_key,
    hyd: e.hyd_group,
    closed: e.closed_at.slice(0, 16),
    opened: e.opened_at.slice(0, 16),
    hrs: e.hours_closed,
    known: e.start_known ? "y" : "n",
    category: e.category,
    sched: e.scheduled ? "y" : "",
    usable: e.usable ? "y" : "",
    dryHrs: e.hours_drying,
    "rain72h": e.rain_72h_before,
    "et0": e.et0_during
  })));
})();
