// Verifies the weather archive's pure functions — shaping, unit coupling,
// catch-up arithmetic, and the reported_at parser.
//
// No jsdom, no D1, no network: every function under test takes its input as a
// plain object, which is why recordWeatherHour() takes `now` and `fetchImpl` as
// arguments instead of reaching for the clock and the network itself.
// Exits NON-ZERO on failure, like verify-history and verify-weather.
import {
  ARCHIVE_VARS, MAX_PAST_DAYS,
  archiveRequestUrl, groupByLocation, shapeArchiveResponse, shapeForecastSnapshot
} from "../public/weather.js";
import { catchupFloor, currentHourTs } from "../weather-history.js";
import { parseReportedAt } from "../history.js";

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

// Two trailheads that round to ONE location, plus a third on its own — the
// fan-out case that must give both co-located keys identical rows.
const TRAILS = [
  { key: "alpha", lat: 32.801, lng: -96.721 },
  { key: "beta", lat: 32.804, lng: -96.724 },
  { key: "gamma", lat: 33.25, lng: -96.66 }
];
const groups = groupByLocation(TRAILS);

const hourly = (base) => Object.fromEntries([
  ["time", [1000, 4600]],
  ...ARCHIVE_VARS.map((v, i) => [v, [base + i, base + i + 100]])
]);

console.log("=== request building ===");
{
  const url = new URL(archiveRequestUrl(groups, { pastDays: 7 }));
  check("groups 3 trailheads into 2 locations", groups.length, 2);
  check("asks for every archive variable", url.searchParams.get("hourly"), ARCHIVE_VARS.join(","));
  check("past_days is passed through", url.searchParams.get("past_days"), "7");
  // The unit coupling that silently rescales two columns if it ever changes.
  check("precipitation_unit is inch (governs ET0 too)", url.searchParams.get("precipitation_unit"), "inch");
  check("temperature_unit is fahrenheit (governs soil temp too)", url.searchParams.get("temperature_unit"), "fahrenheit");

  let threw = false;
  try { archiveRequestUrl(groups, { pastDays: MAX_PAST_DAYS + 1 }); } catch { threw = true; }
  check(`past_days over ${MAX_PAST_DAYS} throws rather than silently truncating`, threw, true);
}

console.log("\n=== response shaping ===");
{
  const rows = shapeArchiveResponse([{ hourly: hourly(0) }, { hourly: hourly(500) }], groups);
  check("one row per trail per hour", rows.length, TRAILS.length * 2);
  check("row is [key, hour_ts, ...ARCHIVE_VARS]", rows[0].length, ARCHIVE_VARS.length + 2);
  check("hour_ts is a number, not a string", typeof rows[0][1], "number");

  const alpha = rows.filter((r) => r[0] === "alpha");
  const beta = rows.filter((r) => r[0] === "beta");
  check("co-located trailheads get identical values", alpha.map((r) => r.slice(1)), beta.map((r) => r.slice(1)));
  const gamma = rows.find((r) => r[0] === "gamma");
  check("a separate location does NOT", gamma[2] === alpha[0][2], false);

  // The rule that keeps a backfilled gap distinguishable from a dry hour.
  const withNull = structuredClone(hourly(0));
  withNull.precipitation = [null, 5];
  const nulled = shapeArchiveResponse([{ hourly: withNull }, { hourly: hourly(0) }], groups);
  check("a null stays NULL, it does not become 0", nulled[0][2], null);

  let threw = false;
  try { shapeArchiveResponse([{ hourly: hourly(0) }], groups); } catch { threw = true; }
  check("a short location array throws", threw, true);
}

console.log("\n=== forecast vintages ===");
{
  // The prediction request's shape: rain, chance of rain, ET0, from local midnight.
  const fc = (pops) => ({ hourly: {
    time: [0, 3600, 7200, 10800],
    precipitation: [0.1, 0.2, null, 0.4],
    precipitation_probability: pops,
    et0_fao_evapotranspiration: [0.001, 0.002, 0.003, 0.004]
  } });
  const rows = shapeForecastSnapshot([fc([10, 20, 30, 40]), fc([50, 60, 70, 80])], groups, 7300, 7200);
  check("one row per trail", rows.length, TRAILS.length);
  check("row is [key, snapshot_ts, horizon_ts, precip, pop, et0]", rows[0].length, 6);
  check("carries the snapshot time", rows[0][1], 7300);
  check("past hours are dropped: horizon is the first hour at or after fromTs", rows[0][2], 7200);
  check("rain is RAW, not weighted by its chance, and a null stays null", JSON.parse(rows[0][3]), [null, 0.4]);
  check("chance of rain is kept alongside it", JSON.parse(rows[0][4]), [30, 40]);
  check("ET0 is sliced to the same hours", JSON.parse(rows[0][5]), [0.003, 0.004]);
  check("co-located trailheads share a location's forecast", rows[1].slice(2), rows[0].slice(2));
  check("a separate location gets its own", JSON.parse(rows[2][4]), [70, 80]);

  let threw = false;
  const gap = fc([1, 2, 3, 4]);
  gap.hourly.time = [0, 3600, 10800, 14400];
  try { shapeForecastSnapshot([gap, gap], groups, 0, 0); } catch { threw = true; }
  check("a gap in the hours throws rather than shifting values onto the wrong hour", threw, true);
}

console.log("\n=== snapshot timing (predictions.js) ===");
{
  const { snapshotDue } = await import("../predictions.js");
  const at = (iso) => Date.parse(iso) / 1000;
  check("an empty table is due", snapshotDue(null, at("2026-12-13T01:00:00Z")), true);
  check("yesterday's 12:00 UTC snapshot still covers 01:00 UTC today",
    snapshotDue(at("2026-12-12T12:05:00Z"), at("2026-12-13T01:00:00Z")), false);
  check("...and is due again from 12:00 UTC",
    snapshotDue(at("2026-12-12T12:05:00Z"), at("2026-12-13T12:00:00Z")), true);
  check("one taken today is not retaken",
    snapshotDue(at("2026-12-13T12:03:00Z"), at("2026-12-13T23:59:00Z")), false);
  check("a snapshot from before 12:00 UTC does not count for the day",
    snapshotDue(at("2026-12-13T01:00:00Z"), at("2026-12-13T13:00:00Z")), true);
}

console.log("\n=== weather_hourly probe (no hour index) ===");
{
  const { lastWrittenKey } = await import("../weather-history.js");
  const rows = shapeArchiveResponse([{ hourly: hourly(0) }, { hourly: hourly(500) }], groups);
  check("the probed trail is the one whose rows are written last",
    lastWrittenKey(groups), rows[rows.length - 1][0]);
}

console.log("\n=== catch-up arithmetic ===");
{
  const hour = currentHourTs(new Date("2026-09-04T12:34:56.000Z"));
  check("currentHourTs floors to the hour", new Date(hour * 1000).toISOString(), "2026-09-04T12:00:00.000Z");
  check("an empty table reaches back 48h", catchupFloor(null, hour), hour - 48 * 3600);
  check("the hour after the last stored one", catchupFloor(hour - 3 * 3600, hour), hour - 2 * 3600);
  // The guard that makes 11 of every 12 cron runs a no-op.
  check("already-recorded hour yields a floor above it", catchupFloor(hour, hour) > hour, true);
  check("a long outage is capped at 48h, not unbounded", catchupFloor(hour - 500 * 3600, hour), hour - 48 * 3600);
}

console.log("\n=== reported_at -> reported_ts ===");
{
  const observed = "2026-09-01T06:00:00.000Z";
  check("relative resolves against observed_at", parseReportedAt("2 mins", observed), "2026-09-01T05:58:00.000Z");
  check("'5 min' singular too", parseReportedAt("5 min", observed), "2026-09-01T05:55:00.000Z");
  check("hours", parseReportedAt("3 hours", observed), "2026-09-01T03:00:00.000Z");
  // Day-granular values stay 10 chars so a reader can tell the precision apart.
  check("an absolute date stays date-only", parseReportedAt("Jul 17, 2026", observed), "2026-07-17");
  check("...and is 10 chars, the precision marker", parseReportedAt("Nov 14, 2025", observed).length, 10);
  check("a resolved relative time is longer than 10", parseReportedAt("2 mins", observed).length > 10, true);
  check("unrecognised text is NULL, not a guess", parseReportedAt("just now", observed), null);
  check("empty is NULL", parseReportedAt("", observed), null);
}

console.log("\n=== standing closures (Big Cedar: Sunday + Monday) ===");
{
  const { scheduledOverlap } = await import("../scripts/build-episodes.js");
  const { localDow } = await import("../closure-classify.js");
  const { TRAILS } = await import("../public/trails.js");
  const bigCedar = TRAILS.find((t) => t.key === "big-cedar");
  const plain = TRAILS.find((t) => t.key === "northshore");
  const ts = (iso) => Date.parse(iso) / 1000;

  check("Big Cedar carries a schedule", bigCedar.scheduledClosure.windows,
    [{ day: 0, from: 0, to: 13 }, { day: 1, from: 0, to: 25 }]);
  // 2026-08-30T05:15Z is Sunday 00:15 LOCAL — the UTC day is already the 30th,
  // so getUTCDay() would answer Sunday here by luck and Monday an hour later.
  check("weekday is local, not UTC", localDow(ts("2026-08-31T02:40:00Z")), 0);

  // The two real episodes in the archive.
  check("Sunday-morning closure is flagged",
    scheduledOverlap(bigCedar, ts("2026-08-30T05:00:00Z"), ts("2026-08-30T17:59:00Z")), 1);
  // Closes 9:40pm Sunday, reopens 1am TUESDAY — the overhang the grace absorbs.
  check("Monday closure reopening after midnight is flagged",
    scheduledOverlap(bigCedar, ts("2026-08-31T02:38:00Z"), ts("2026-09-01T05:58:00Z")), 1);

  // The lead-in. Both episodes above START on a day that is itself scheduled, so
  // neither exercised the case the comment on scheduledOverlap() describes: Big
  // Cedar's SUNDAY closure was observed beginning 11:28pm SATURDAY, and the
  // hour-by-hour scan used to begin at that Saturday hour and bail immediately.
  check("a Saturday-evening start of the Sunday closure is flagged",
    scheduledOverlap(bigCedar, ts("2026-09-13T04:28:00Z"), ts("2026-09-13T18:00:00Z")), 1);
  // The grace is one-sided and small: it reaches back across an evening, not
  // across an afternoon, so a Saturday-afternoon closure is still a real one.
  check("a Saturday AFTERNOON start is not",
    scheduledOverlap(bigCedar, ts("2026-09-12T19:00:00Z"), ts("2026-09-13T18:00:00Z")), 0);

  // A closure that starts on a scheduled day but runs deep into the week is a
  // weather closure wearing a Sunday hat, and must NOT be written off.
  check("Sunday -> Thursday is NOT written off as scheduled",
    scheduledOverlap(bigCedar, ts("2026-08-30T05:00:00Z"), ts("2026-09-03T17:00:00Z")), 0);
  check("a Wednesday closure is not scheduled",
    scheduledOverlap(bigCedar, ts("2026-09-02T14:00:00Z"), ts("2026-09-03T14:00:00Z")), 0);
  // Hours, not whole days: Sunday is shut only until 1pm.
  check("a closure Sunday 1am that outlasts 1pm by more than the grace is not the schedule",
    scheduledOverlap(bigCedar, ts("2026-08-30T06:00:00Z"), ts("2026-08-31T01:00:00Z")), 0);
  check("a trail with no schedule never flags",
    scheduledOverlap(plain, ts("2026-08-30T05:00:00Z"), ts("2026-08-30T17:59:00Z")), 0);
}

console.log("\n=== non-weather closures ===");
{
  const { knownNonWeather } = await import("../closure-classify.js");
  const { TRAILS } = await import("../public/trails.js");
  const mineola = TRAILS.find((t) => t.key === "mineola-nature-preserve");
  const plain = TRAILS.find((t) => t.key === "northshore");
  const ts = (iso) => Date.parse(iso) / 1000;

  check("Mineola carries the concert closure", !!mineola.knownNonWeatherClosures?.length, true);
  check("a closure on the recorded day is matched",
    /Concert/.test(knownNonWeather(mineola, ts("2026-09-04T15:01:00Z")) || ""), true);
  // The concert closed 7pm Sep 4 local, which is Sep 5 in UTC (the day compared).
  check("the real concert closure (observed Sep 5 UTC) is matched",
    /Concert/.test(knownNonWeather(mineola, ts("2026-09-05T00:01:14Z")) || ""), true);
  // Its window ends Sep 5, so Mineola's Oct 2 rain closure counts as weather again.
  check("a closure AFTER the recorded window is not matched",
    knownNonWeather(mineola, ts("2026-10-02T17:00:34Z")), null);
  // to: null means "still going" — an open-ended closure must keep matching.
  const openEnded = { knownNonWeatherClosures: [{ from: "2026-09-04", to: null, reason: "Trail work" }] };
  check("an open-ended closure still matches later",
    knownNonWeather(openEnded, ts("2026-11-06T12:00:00Z")), "Trail work");
  check("a closure BEFORE the recorded window is not matched",
    knownNonWeather(mineola, ts("2026-08-30T12:00:00Z")), null);
  check("a trail with no record returns null", knownNonWeather(plain, ts("2026-09-04T15:01:00Z")), null);
}

console.log("\n=== closure classification (the gate on any prediction) ===");
{
  const { classifyClosure, startsScheduledClosure, inScheduledClosure, scheduledReopen, pastSchedule, STALE_CLOSURE_DAYS } = await import("../closure-classify.js");
  const { TRAILS } = await import("../public/trails.js");
  const ts = (iso) => Date.parse(iso) / 1000;
  const bigCedar = TRAILS.find((t) => t.key === "big-cedar");
  const mineola = TRAILS.find((t) => t.key === "mineola-nature-preserve");
  const plain = TRAILS.find((t) => t.key === "northshore");

  // Synthetic weather: a dry baseline, optionally a wet spell before `at`.
  const hours = (at, { rain = 0, sm = 0.06 } = {}) => {
    const rows = [];
    for (let h = at - 10 * 24 * 3600; h <= at; h += 3600) {
      const recent = h >= at - 72 * 3600;
      rows.push({ hour_ts: h, precip_in: recent ? rain : 0, soil_moist_0_1: recent ? sm : 0.06 });
    }
    return rows;
  };

  const dry = ts("2026-09-09T18:00:00Z");
  check("rain before closing => weather, predictable",
    (({ category, predictable }) => [category, predictable])(classifyClosure(plain, dry, hours(dry, { rain: 0.02, sm: 0.30 }), dry)),
    ["weather", true]);
  check("nothing before closing => unexplained, NOT predictable",
    (({ category, predictable }) => [category, predictable])(classifyClosure(plain, dry, hours(dry), dry)),
    ["unexplained", false]);
  check("a recorded cause outranks the weather",
    classifyClosure(mineola, ts("2026-09-04T15:01:00Z"), hours(ts("2026-09-04T15:01:00Z"), { rain: 0.5, sm: 0.4 }), ts("2026-09-04T15:01:00Z")).category,
    "known-non-weather");
  const old = ts("2026-06-01T12:00:00Z");
  check(`closed over ${STALE_CLOSURE_DAYS} days => stale, NOT predictable`,
    classifyClosure(plain, old, hours(old, { rain: 0.5, sm: 0.4 }), dry).category, "stale");

  // The regression that made a routine Sunday closure the only "usable" row.
  const satNight = ts("2026-09-06T04:28:00Z");   // 11:28pm SATURDAY local
  check("a Sunday closure starting Saturday night counts as scheduled",
    startsScheduledClosure(bigCedar, satNight), true);
  check("...and is therefore NOT predictable as a drying event",
    classifyClosure(bigCedar, satNight, hours(satNight, { sm: 0.30 }), satNight).predictable, false);
  // The lead window must not swallow an ordinary weekday closure.
  const thu = ts("2026-09-10T18:00:00Z");
  check("a Thursday closure is not caught by the lead window",
    startsScheduledClosure(bigCedar, thu), false);
  // Sunday afternoon is open time: a rain closure then is a real one.
  check("a Sunday 3pm closure is NOT scheduled", startsScheduledClosure(bigCedar, ts("2026-09-13T20:00:00Z")), false);
  check("...but Sunday 9:40pm leads into Monday's window", startsScheduledClosure(bigCedar, ts("2026-09-14T02:40:00Z")), true);
  check("Sunday 12:59pm is inside the window", inScheduledClosure(bigCedar, ts("2026-09-13T17:59:00Z")), true);
  check("Sunday 1pm is not", inScheduledClosure(bigCedar, ts("2026-09-13T18:00:00Z")), false);
  check("Tuesday 12:30am is still Monday's closure", inScheduledClosure(bigCedar, ts("2026-09-15T05:30:00Z")), true);
  check("Tuesday 1am is not", inScheduledClosure(bigCedar, ts("2026-09-15T06:00:00Z")), false);
  check("the Sunday closure (from Saturday night) ends 1pm Sunday",
    scheduledReopen(bigCedar, satNight), ts("2026-09-06T18:00:00Z"));
  check("the Monday closure ends 1am Tuesday",
    scheduledReopen(bigCedar, ts("2026-09-14T02:40:00Z")), ts("2026-09-15T06:00:00Z"));
  check("a Monday-noon estimate moves to 1am Tuesday",
    pastSchedule(bigCedar, ts("2026-09-14T17:00:00Z")), ts("2026-09-15T06:00:00Z"));
  check("a Thursday estimate is left alone", pastSchedule(bigCedar, thu), thu);
  // Stewards close ahead of the rain. Big Cedar, 2026-12-03: closed 8:20am with
  // 0.047 in on the radar, then 0.067 in more at 2-3pm.
  const ahead = (afterH, inches) => hours(dry, { rain: 0, sm: 0.06 })
    .concat([{ hour_ts: dry + afterH * 3600, precip_in: inches, soil_moist_0_1: 0.06 }]);
  check("rain 7 h AFTER closing still explains it => weather",
    classifyClosure(plain, dry, ahead(7, 0.114), dry + 8 * 3600).category, "weather");
  check("rain 30 h after closing is a different storm => unexplained",
    classifyClosure(plain, dry, ahead(30, 0.5), dry + 31 * 3600).category, "unexplained");
  check("soil rose but rainfall disagrees => still weather, flagged disputed",
    (({ category, disputed }) => [category, disputed])(classifyClosure(plain, dry, hours(dry, { rain: 0, sm: 0.30 }), dry)),
    ["weather", true]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
