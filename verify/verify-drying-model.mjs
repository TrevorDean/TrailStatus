// Verifies the drying model (drying-model.js) and the live predictor built on it
// (predictions.js): the bucket fills, caps and drains; a closure made ahead of
// the rain is not "reopened" before the rain arrives; a closure the rain does
// not explain gets no time at all; night-time crossings wait for a steward; an
// open trail that is merely still damp is not "about to close"; and every
// non-weather closure category declines to predict.
//
// No jsdom, no D1, no network — synthetic rows only.
// Exits NON-ZERO on failure, like verify-rain-history.
import { simulate, predictReopen, predictClose, wasWetted, snapToWindow, localHour, drainTime } from "../drying-model.js";
import { DRYING_PARAMS } from "../public/drying-params.js";
import { predictTrail, closureStarts, logRows, predictionsDue, packObservations, unpackObservations, freshReadFrom } from "../predictions.js";
import { shapePredictionForecast } from "../public/weather.js";
import { TRAILS } from "../public/trails.js";

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

const H = 3600;
// Wednesday 2026-10-07, noon CDT — not a scheduled-closure day for any trail.
const T0 = Date.parse("2026-10-07T17:00:00Z") / 1000;
const PARAMS = {
  variant: "et0", tBase: null, cap: 1, open: 0.1, close: 0.2,
  kAll: 1, k: {}, trailMult: {}, reopenWindow: { from: 8, to: 20 }, bandHours: 24
};
const TRAIL = { key: "t", hydGroup: "D" };
// n hourly rows from `from`; fn(i) supplies { rain, et0 } for hour i.
const rows = (from, n, fn) => Array.from({ length: n }, (_, i) => {
  const { rain = 0, et0 = 0.01 } = fn(i) || {};
  return { trail_key: "t", hour_ts: from + i * H, precip_in: rain, et0_in: et0 };
});

console.log("=== the bucket ===");
{
  const s = simulate(rows(T0, 3, (i) => (i === 0 ? { rain: 0.5, et0: 0 } : { et0: 0.1 })), TRAIL, PARAMS);
  check("fills with rain, drains by k·ET0", s.map((p) => +p.w.toFixed(2)), [0.5, 0.4, 0.3]);
  const capped = simulate(rows(T0, 1, () => ({ rain: 3, et0: 0 })), TRAIL, PARAMS);
  check("capped: 3 in fills it no further than `cap`", capped[0].w, 1);
  const floor = simulate(rows(T0, 2, () => ({ et0: 0.5 })), TRAIL, PARAMS);
  check("never below empty", floor.map((p) => p.w), [0, 0]);
  const fast = simulate(rows(T0, 2, (i) => (i === 0 ? { rain: 0.5, et0: 0 } : { et0: 0.1 })), TRAIL,
    { ...PARAMS, k: { D: 2 } });
  check("soil-group rate scales the drying", +fast[1].w.toFixed(2), 0.3);
  // A hand-set dryingMult (trails.js) stacks on the fitted rate (2026-12-15).
  const handFast = simulate(rows(T0, 2, (i) => (i === 0 ? { rain: 0.5, et0: 0 } : { et0: 0.1 })),
    { ...TRAIL, dryingMult: 2 }, PARAMS);
  check("a hand-set dryingMult doubles the drying", +handFast[1].w.toFixed(2), 0.3);
  check("Red Kane Park carries dryingMult 2", TRAILS.find((t) => t.key === "red-kane-park")?.dryingMult, 2);
  const temp = simulate([{ hour_ts: T0, precip_in: 0.5, temp_f: 90 }], TRAIL, { ...PARAMS, variant: "temp", tBase: 50 });
  check("temp variant dries on degree-hours above the base", +temp[0].w.toFixed(3), 0.48);
}

console.log("\n=== reopening ===");
{
  // Steward closes at T0; the inch of rain arrives two hours LATER.
  const r = rows(T0 - 24 * H, 24 * 10, (i) => (i === 26 ? { rain: 1, et0: 0 } : {}));
  const s = simulate(r, TRAIL, PARAMS);
  const reopen = predictReopen(s, T0, PARAMS);
  check("a closure ahead of the rain is NOT reopened before the rain arrives", reopen > T0 + 80 * H, true);
  check("...and lands inside the steward window", localHour(reopen) >= 8 && localHour(reopen) < 20, true);

  const dry = simulate(rows(T0 - 24 * H, 24 * 5, () => ({})), TRAIL, PARAMS);
  check("no rain at all: no prediction, not 'reopens now'", predictReopen(dry, T0, PARAMS), null);
  check("...and wasWetted() says so", wasWetted(dry, T0, PARAMS), false);

  const late = simulate(rows(T0 - 24 * H, 24 * 10, (i) => (i === 24 + 48 ? { rain: 1, et0: 0 } : {})), TRAIL, PARAMS);
  check("rain two days after the closure is a different closure: no prediction", predictReopen(late, T0, PARAMS), null);

  const never = simulate(rows(T0, 24, (i) => (i === 0 ? { rain: 1, et0: 0 } : { et0: 0 })), TRAIL, PARAMS);
  check("wet but never drains within the series: null, not a guess", predictReopen(never, T0, PARAMS), null);
}

console.log("\n=== the steward window ===");
{
  const oneAm = Date.parse("2026-10-08T06:00:00Z") / 1000; // 1am CDT
  check("1am local waits for 8am local", snapToWindow(oneAm, { from: 8, to: 20 }), Date.parse("2026-10-08T13:00:00Z") / 1000);
  check("9pm local waits for 8am next day", snapToWindow(Date.parse("2026-10-08T02:00:00Z") / 1000, { from: 8, to: 20 }),
    Date.parse("2026-10-08T13:00:00Z") / 1000);
  check("inside the window: unchanged", snapToWindow(T0, { from: 8, to: 20 }), T0);
  check("no window: unchanged", snapToWindow(oneAm, null), oneAm);
}

console.log("\n=== closing ===");
{
  const damp = simulate(rows(T0 - 5 * H, 30, (i) => (i === 0 ? { rain: 0.6, et0: 0 } : { et0: 0.001 })), TRAIL, PARAMS);
  check("an open trail that is merely still damp is not 'about to close'", predictClose(damp, T0, PARAMS), null);
  const storm = simulate(rows(T0, 30, (i) => (i === 5 ? { rain: 0.3, et0: 0 } : {})), TRAIL, PARAMS);
  check("forecast rain crossing `close` flags that hour", predictClose(storm, T0, PARAMS), T0 + 5 * H);
  const drizzle = simulate(rows(T0, 30, (i) => (i === 5 ? { rain: 0.1, et0: 0 } : {})), TRAIL, PARAMS);
  check("rain below `close` flags nothing", predictClose(drizzle, T0, PARAMS), null);
}

console.log("\n=== per-trail numbers ===");
{
  const storm = simulate(rows(T0, 30, (i) => (i === 5 ? { rain: 0.3, et0: 0 } : {})), TRAIL, PARAMS);
  check("a trail's own close line is used (0.3 in does not reach its 0.5)",
    predictClose(storm, T0, { ...PARAMS, trailClose: { t: 0.5 } }, TRAIL), null);
  check("...and the shared line for a trail without one",
    predictClose(storm, T0, { ...PARAMS, trailClose: { other: 0.5 } }, TRAIL), T0 + 5 * H);

  const r = rows(T0 - 24 * H, 24 * 10, (i) => (i === 26 ? { rain: 1, et0: 0 } : {}));
  const s = simulate(r, TRAIL, PARAMS);
  const drained = drainTime(s, T0, PARAMS);
  const plain = predictReopen(s, T0, PARAMS, TRAIL);
  const delayed = predictReopen(s, T0, { ...PARAMS, trailDelay: { t: 12 } }, TRAIL);
  check("steward delay: reopening comes at least that long after draining", delayed >= drained + 12 * H, true);
  check("...later than with no delay", delayed > plain, true);
  check("...still inside the steward window", localHour(delayed) >= 8 && localHour(delayed) < 20, true);
  check("the shared delay covers a trail without its own", predictReopen(s, T0, { ...PARAMS, delay: 12 }, TRAIL), delayed);
  check("no delay at all in an older params file", predictReopen(s, T0, PARAMS, TRAIL), snapToWindow(drained, PARAMS.reopenWindow));
}

console.log("\n=== trails that never close ===");
{
  const NC = { ...PARAMS, neverCloses: ["t"] };
  const fc = rows(T0, 24 * 7, () => ({}));
  // An inch ten hours ago: the bucket is full and drains 0.01 in/h to `open`.
  const soaked = rows(T0 - 48 * H, 48, (i) => (i === 38 ? { rain: 1, et0: 0 } : {}));
  const m = predictTrail(TRAIL, "Open", null, soaked, fc, T0, NC);
  check("heavy rain received: 'muddy'", m.basis, "muddy");
  check("...until the bucket drains to `open`, ~80 h from now", Math.abs(m.muddyUntil - (T0 + 80 * H)) <= H, true);
  check("...and never a close warning", m.closeAt, undefined);
  const stillWet = predictTrail(TRAIL, "Open", null, soaked, rows(T0, 24, () => ({ et0: 0 })), T0, NC);
  check("forecast ends before it dries: 'muddy' with no end time", [stillWet.basis, stillWet.muddyUntil, typeof stillWet.muddyAfter], ["muddy", undefined, "number"]);

  const coming = predictTrail(TRAIL, "Open", null, rows(T0 - 48 * H, 48, () => ({})), rows(T0, 72, (i) => (i === 10 ? { rain: 0.5, et0: 0 } : {})), T0, NC);
  check("heavy rain only forecast: no warning, no note yet", [coming.basis, coming.closeAt], ["never-closes", undefined]);
  const dried = predictTrail(TRAIL, "Open", null, rows(T0 - 200 * H, 200, (i) => (i === 10 ? { rain: 1, et0: 0 } : {})), fc, T0, NC);
  check("rained long ago and drained since: no note", dried.basis, "never-closes");
  check("all-weather wins: Oak Cliff gets no muddy note",
    predictTrail({ ...TRAIL, allWeather: true }, "Open", null, soaked, fc, T0, NC).basis, "all-weather");
  check("a muddy note is not logged (no steward decision to grade)", logRows({ t: m }, { t: "Open" }, T0).length, 0);
  check("every shipped never-closes key is a real trail",
    (DRYING_PARAMS.neverCloses || []).every((k) => TRAILS.some((t) => t.key === k)), true);
  check("...and none of them is all-weather",
    (DRYING_PARAMS.neverCloses || []).some((k) => TRAILS.find((t) => t.key === k)?.allWeather), false);
}

console.log("\n=== predictTrail: who gets a time ===");
{
  const wet = rows(T0 - 48 * H, 48, (i) => (i === 40 ? { rain: 1, et0: 0 } : {}));
  const fc = rows(T0, 24 * 7, () => ({}));
  const p = predictTrail(TRAIL, "Closed", T0 - 6 * H, wet, fc, T0, PARAMS);
  check("weather closure: a reopening time", [p.basis, typeof p.reopenAt], ["weather", "number"]);

  const bigCedar = TRAILS.find((t) => t.key === "big-cedar");
  const sunday = Date.parse("2026-10-11T15:00:00Z") / 1000; // Sunday 10am CDT
  const sun = predictTrail(bigCedar, "Closed", sunday, rows(sunday - 48 * H, 48, (i) => (i === 40 ? { rain: 1, et0: 0 } : {})),
    rows(sunday, 48, () => ({ et0: 0.05 })), sunday + H, PARAMS);
  const sunOnePm = Date.parse("2026-10-11T18:00:00Z") / 1000;
  check("scheduled closure, still wet at 1pm: a drying time from the window's end",
    [sun.basis, new Date(sun.reopenAt * 1000).toISOString()], ["weather", "2026-10-13T06:00:00.000Z"]);
  const sunDry = predictTrail(bigCedar, "Closed", sunday, rows(sunday - 48 * H, 48, () => ({})),
    rows(sunday, 48, () => ({})), sunday + H, PARAMS);
  check("scheduled closure, dry: reopens when the window ends", [sunDry.basis, sunDry.reopenAt], ["scheduled", sunOnePm]);
  const monday = Date.parse("2026-10-12T17:00:00Z") / 1000; // Monday noon CDT
  const tue1am = Date.parse("2026-10-13T06:00:00Z") / 1000;
  const mon = predictTrail(bigCedar, "Closed", Date.parse("2026-10-12T02:40:00Z") / 1000,
    rows(monday - 48 * H, 48, () => ({})), rows(monday, 48, () => ({})), monday, PARAMS);
  check("Monday closure: reopens 1am Tuesday", [mon.basis, mon.reopenAt], ["scheduled", tue1am]);
  // Thursday rain closure whose bucket drains on a Monday morning: not until Tuesday.
  const thuClose = Date.parse("2026-10-08T17:00:00Z") / 1000;
  const drainMon = rows(thuClose - 24 * H, 24 * 6, (i) => (i === 20 ? { rain: 1, et0: 0 } : { et0: 0.0085 }));
  const late = predictTrail(bigCedar, "Closed", thuClose, drainMon, [], thuClose + H, { ...PARAMS, reopenWindow: null });
  check("a drying estimate landing in Monday's window moves to 1am Tuesday",
    [late.basis, new Date(late.reopenAt * 1000).toISOString()], ["weather", "2026-10-13T06:00:00.000Z"]);
  // A forecast closure that falls inside Monday's window, drained before it ends: no warning.
  const sunPm = Date.parse("2026-10-11T21:00:00Z") / 1000; // Sunday 4pm CDT
  const monRain = rows(sunPm, 48, (i) => (i === 12 ? { rain: 0.3, et0: 0 } : { et0: 0.05 }));
  check("a closure forecast inside the schedule, dry again by 1am Tuesday: no warning",
    predictTrail(bigCedar, "Open", null, rows(sunPm - 24 * H, 24, () => ({})), monRain, sunPm, PARAMS).basis, "open");
  const monSoak = rows(sunPm, 48, (i) => (i === 12 ? { rain: 1, et0: 0 } : { et0: 0.001 }));
  check("...but still soaked at 1am Tuesday: warns for then",
    predictTrail(bigCedar, "Open", null, rows(sunPm - 24 * H, 24, () => ({})), monSoak, sunPm, PARAMS).closeAt, tue1am);

  const known = { ...TRAIL, knownNonWeatherClosures: [{ from: "2026-10-07", to: null, reason: "race" }] };
  check("known non-weather closure: declines", predictTrail(known, "Closed", T0 - H, wet, fc, T0, PARAMS).basis, "known-non-weather");

  check("closure start unknown: declines", predictTrail(TRAIL, "Closed", null, wet, fc, T0, PARAMS).basis, "unknown-start");

  const dry = rows(T0 - 48 * H, 48, () => ({}));
  const unexplained = predictTrail(TRAIL, "Closed", T0 - 6 * H, dry, fc, T0, PARAMS);
  check("no rain behind the closure: declines", [unexplained.basis, unexplained.reopenAt], ["unexplained", undefined]);

  // Rain 22 h ago, closed 20 h ago, drained ~16 h ago: overdue, but within the 24 h band...
  const drained = rows(T0 - 120 * H, 120, (i) => (i === 98 ? { rain: 0.3, et0: 0 } : { et0: 0.05 }));
  const within = predictTrail(TRAIL, "Closed", T0 - 20 * H, drained, fc, T0, PARAMS);
  check("drained recently: 'any time now', pinned to a future steward window", [within.overdue, within.reopenAt > T0], [true, true]);
  // ...and far past it.
  const long = rows(T0 - 240 * H, 240, (i) => (i === 10 ? { rain: 0.3, et0: 0 } : { et0: 0.05 }));
  const beyond = predictTrail(TRAIL, "Closed", T0 - 230 * H, long, fc, T0, PARAMS);
  check("drained long ago, still shut: declines rather than repeating 'any time now'", [beyond.basis, beyond.reopenAt], ["overdue", undefined]);

  const openStorm = predictTrail(TRAIL, "Open", null, dry, rows(T0, 72, (i) => (i === 10 ? { rain: 0.5, et0: 0 } : {})), T0, PARAMS);
  check("open trail, heavy rain in 10 h: closeAt", openStorm.closeAt, T0 + 10 * H);
  const openFar = predictTrail(TRAIL, "Open", null, dry, rows(T0, 24 * 7, (i) => (i === 100 ? { rain: 0.5, et0: 0 } : {})), T0, PARAMS);
  check("open trail, rain beyond 48 h: no warning yet", [openFar.basis, openFar.closeAt], ["open", undefined]);
  const allWeather = predictTrail({ ...TRAIL, allWeather: true }, "Open", null, dry, rows(T0, 72, (i) => (i === 10 ? { rain: 0.5, et0: 0 } : {})), T0, PARAMS);
  check("all-weather trail, heavy rain in 10 h: never warned", [allWeather.basis, allWeather.closeAt], ["all-weather", undefined]);
  check("Oak Cliff is flagged all-weather", TRAILS.find((t) => t.key === "oak-cliff-nature-preserve")?.allWeather, true);
  check("no data: declines", predictTrail(TRAIL, "Closed", T0, [], fc, T0, PARAMS).basis, "no-data");
}

console.log("\n=== closureStarts ===");
{
  const ev = (trail_key, prev_status, status, observed_at) => ({ trail_key, prev_status, status, observed_at, reported_ts: null });
  const s = closureStarts([
    ev("a", "Open", "Closed", "2026-10-01T13:00:00Z"),
    ev("a", "Closed", "Wet", "2026-10-03T13:00:00Z"),
    ev("b", null, "Closed", "2026-09-01T00:00:00Z"),
    ev("c", "Open", "Closed", "2026-10-01T00:00:00Z"),
    ev("c", "Closed", "Open", "2026-10-05T00:00:00Z"),
    ev("d", "Wet", "Closed", "2026-10-02T00:00:00Z")
  ]);
  check("Closed → Wet keeps the original start", s.a, Date.parse("2026-10-01T13:00:00Z") / 1000);
  check("first-ever sighting already closed: unknown start", s.b, null);
  check("reopened: no current closure", "c" in s, false);
  check("closed-to-closed with nothing rideable before it in view: unknown start", s.d, null);
}

console.log("\n=== the forecast feed ===");
{
  const groups = [{ lat: 1, lng: 2, keys: ["x", "y"] }];
  const shaped = shapePredictionForecast([{ hourly: {
    time: [100, 200, 300],
    precipitation: [0.5, 0.5, null],
    precipitation_probability: [40, null, 50],
    et0_fao_evapotranspiration: [0.01, null, 0.02]
  } }], groups);
  check("rain weighted by its probability; no probability = as given; NULL stays NULL",
    shaped.x.map((r) => r.precip_in), [0.2, 0.5, null]);
  check("ET0 passes through, NULL kept", shaped.x.map((r) => r.et0_in), [0.01, null, 0.02]);
  check("fanned out to every trail in the group", shaped.y === shaped.x, true);
}

console.log("\n=== the prediction log ===");
{
  const preds = {
    a: { basis: "weather", reopenAt: 500, w: 0.4 },
    b: { basis: "forecast", closeAt: 600, w: 0.1 },
    c: { basis: "weather", reopenAt: 700, overdue: true, w: 0.05 },
    d: { basis: "weather", reopenAfter: 800, w: 0.9 },
    e: { basis: "scheduled", reopenAt: 900, w: 0 },
    f: { basis: "open", w: 0 },
    g: { basis: "overdue", w: 0 },
    h: { basis: "unknown-status" }
  };
  const got = logRows(preds, { a: "Closed", b: "Caution" }, 123.7);
  check("only entries carrying a time are logged", got.map((r) => r[0]), ["a", "b", "c", "d", "e"]);
  check("row shape matches the table's columns",
    got[0], ["a", 123, "weather", "Closed", 500, null, null, 0, 0.4]);
  check("a close warning keeps the status it was made against", got[1].slice(2, 7), ["forecast", "Caution", null, null, 600]);
  check("'Due to reopen' is flagged overdue", got[2][7], 1);
  check("a missing status is NULL, not a guess", got[3][3], null);
}

console.log("\n=== predictionsDue: once per clock hour ===");
{
  const at = (iso) => Date.parse(iso) / 1000;
  check("no earlier run: due at once", predictionsDue(null, at("2026-12-17T03:02:00Z")), true);
  check("too early in the hour (the rain hour may not be in yet)", predictionsDue("2026-12-17T02:10:00Z", at("2026-12-17T03:05:00Z")), false);
  check("first tick past :08 is due", predictionsDue("2026-12-17T02:10:00Z", at("2026-12-17T03:10:00Z")), true);
  check("already ran this hour", predictionsDue("2026-12-17T03:10:00Z", at("2026-12-17T03:55:00Z")), false);
  check("a run in this hour's first minutes (first ever) does not block :10", predictionsDue("2026-12-17T03:02:00Z", at("2026-12-17T03:10:00Z")), true);
  check("a missed hour is caught up on the next tick", predictionsDue("2026-12-17T01:10:00Z", at("2026-12-17T03:15:00Z")), true);
}

console.log("\n=== observation cache: the model sees exactly the rows a full read gives ===");
{
  const now = Date.parse("2026-12-17T03:10:00Z") / 1000;
  const since = now - 10 * 24 * H;
  const weather = [], rain = [];
  for (let h = Math.ceil((since - 5 * H) / H) * H; h < now; h += H) {
    weather.push({ trail_key: "a", hour_ts: h, precip_in: h % 7 ? 0 : 0.0123456789, et0_in: 0.004, soil_moist_0_1: h % 5 ? null : 0.31 });
    if (h % 3) rain.push({ trail_key: "a", hour_ts: h, rain_in: h % 11 ? 0 : 0.37, source: h % 2 ? "mrms" : "nbm" });
  }
  const settled = Math.floor((now - 72 * H) / H) * H;
  const cache = JSON.parse(JSON.stringify(packObservations(weather, rain, since, settled)));
  check("a good cache: read D1 only from its end", freshReadFrom(cache, since + H, now + H), settled);
  const back = unpackObservations(cache, since + H);
  const want = (rows) => rows.filter((r) => r.hour_ts >= since + H && r.hour_ts < settled);
  check("weather rows survive the round trip exactly", back.weather, want(weather));
  check("rain rows survive the round trip exactly", back.rain, want(rain));
  check("no cache: full read", freshReadFrom(null, since, now), since);
  check("another version: full read", freshReadFrom({ ...cache, v: 99 }, since, now), since);
  check("too old to reach the window: full read", freshReadFrom({ ...cache, until: since - H }, since, now), since);
  check("starts after the window: full read", freshReadFrom({ ...cache, from: since + H }, since, now), since);
  check("holds unsettled hours: full read", freshReadFrom({ ...cache, until: now - H }, since, now), since);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
