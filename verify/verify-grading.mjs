// The grading rules shared by the weekly report (grade-predictions.js) and the
// accuracy scoreboard (accuracy-scoreboard.js), on a tiny made-up storm: one
// trail that closes and reopens, one that is warned but never closes, one that
// closes with no warning at all. Pins what counts as warned in time, a false
// alarm, a miss, and which lead bucket a reopening estimate lands in.
//
// No jsdom, no D1, no network. Exits NON-ZERO on failure.
import { gradeWindow, warnedInTime } from "../scripts/grading.js";

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

const H = 3600;
const T0 = Date.parse("2026-11-01T12:00:00Z") / 1000;  // log starts
const RAIN = T0 + 60 * H;                               // the storm: 60 dry hours, then rain
const CLOSE = RAIN + 2 * H;                             // wet-trail closes 2 h into it
const REOPEN = CLOSE + 40 * H;
const iso = (t) => new Date(t * 1000).toISOString();
const trails = ["wet-trail", "warned-dry", "unwarned"];
const meta = Object.fromEntries(trails.map((k) => [k, { key: k }]));

// Every trail gets the same rain: dry, then 0.5 in for three hours.
const rainRows = trails.flatMap((k) => Array.from({ length: 120 }, (_, i) => {
  const hour_ts = T0 + i * H;
  return { trail_key: k, hour_ts, rain_in: hour_ts >= RAIN && hour_ts < RAIN + 3 * H ? 0.5 : 0 };
}));

const events = [
  { trail_key: "wet-trail", prev_status: null, status: "Open", reported_ts: null, observed_at: iso(T0) },
  { trail_key: "wet-trail", prev_status: "Open", status: "Closed", reported_ts: null, observed_at: iso(CLOSE) },
  { trail_key: "wet-trail", prev_status: "Closed", status: "Open", reported_ts: null, observed_at: iso(REOPEN) },
  { trail_key: "warned-dry", prev_status: null, status: "Open", reported_ts: null, observed_at: iso(T0) },
  { trail_key: "unwarned", prev_status: null, status: "Open", reported_ts: null, observed_at: iso(T0) },
  { trail_key: "unwarned", prev_status: "Open", status: "Closed", reported_ts: null, observed_at: iso(CLOSE + H) }
];

const row = (k, made_at, extra) => ({ trail_key: k, made_at, basis: "weather", status: "Open", reopen_at: null, reopen_after: null, close_at: null, overdue: 0, ...extra });
const logRows = [
  // A close warning 20 h ahead, giving a time 3 h off: within the 24 h match.
  row("wet-trail", CLOSE - 20 * H, { basis: "forecast", close_at: CLOSE + 3 * H }),
  // Reopening estimates: 30 h before (24-48 bucket), 6 h late; 5 h before (0-12), 2 h early.
  row("wet-trail", REOPEN - 30 * H, { status: "Closed", reopen_at: REOPEN + 6 * H }),
  row("wet-trail", REOPEN - 5 * H, { status: "Closed", reopen_at: REOPEN - 2 * H }),
  // Warned about the storm; never closed in it.
  row("warned-dry", CLOSE - 10 * H, { basis: "forecast", close_at: CLOSE })
];

const g = gradeWindow({ logRows, events, rainRows, since: T0, until: T0 + 120 * H, meta });
const byTrail = Object.fromEntries(g.closures.map((c) => [c.trail, c]));

console.log("=== closures ===");
check("one storm found", g.starts.length, 1);
check("wet-trail's closure is a rain closure", byTrail["wet-trail"]?.category, "weather");
check("...warned in time", warnedInTime(byTrail["wet-trail"]), true);
check("...20 h ahead", byTrail["wet-trail"]?.aheadH, 20);
check("an unwarned rain closure is a miss", byTrail["unwarned"]?.result, "NO WARNING");

console.log("\n=== false alarms ===");
check("warned-dry is the one false alarm", g.falseAlarms.map((f) => f.key), ["warned-dry"]);
check("out of two warned trail-storms", g.warnedTrailStorms.size, 2);

console.log("\n=== reopenings ===");
const r = g.reopenings.find((x) => x.trail === "wet-trail");
check("the reopening belongs to the storm", r?.storm, 0);
check("lead buckets and signed errors", r?.bucketErr, { "0-12 h": -2, "24-48 h": 6 });
check("the unwarned trail has not reopened", g.reopenings.some((x) => x.trail === "unwarned"), false);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
