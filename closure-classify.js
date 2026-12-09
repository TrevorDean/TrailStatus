// Why a trail is closed — the question that must be answered BEFORE any
// reopening prediction is attempted.
//
// "When will this trail open next?" is only a weather question for closures the
// weather caused. For a standing schedule the answer is a calendar lookup; for a
// concert it is unknowable; for a trail shut since March it is not a drying
// question at all. A model that answers all of them with a drying curve is
// confidently wrong three times out of four, and the archive says so: of the
// closures recorded so far, ZERO were drying events.
//
// So this classifies first and predicts never. It is deliberately shared between
// the retrospective path (scripts/build-episodes.js, labelling training rows)
// and any future live path (classifying a closure the moment it happens, with no
// reopen to look at yet) — the same reason public/weather.js is the one place a
// request is built. A live classifier and a training labeller that disagree
// would mean fitting on one definition and predicting on another.
//
// THE STATUS FIELD CANNOT TELL YOU THIS. 55 of the 58 trailheads are Trailforks
// "regions", which report a bare Open/Closed with no condition; only 3 report the
// Ideal/Dry/Wet/Prevalent Mud vocabulary. Wetness therefore has to be inferred
// from the weather archive for almost the whole network. That is the entire
// reason weather_hourly exists.

const HOUR = 3600;

// Matches build-episodes.js, and lives here so the two cannot drift apart.
export const NO_RAIN_IN = 0.05;      // inches over the look-back window
export const NO_SOIL_RISE = 0.05;    // m³/m³ rise above the preceding baseline
export const WET_LOOKBACK_H = 72;

// Stewards close as the rain starts, or ahead of the forecast, so the rain that
// explains a closure can land AFTER it. Big Cedar closed at 3:26pm on
// 2026-09-30, in the middle of the 0.16 in hour that closed it; a window ending
// at closedTs saw 0.008 in and called it "unexplained".
//
// CLOSE_LEAD_H is how far past the closure the FIT reads the bucket level
// (scripts/fit-drying-model.js closeLevels()) — "how wet was it when they shut
// the gate". It stays small: a storm already arriving, not tomorrow's.
export const CLOSE_LEAD_H = 3;

// RAIN_AFTER_CLOSE_H is how far past the closure the CLASSIFIER counts rain
// when deciding whether weather explains it. Three hours was too short: Big
// Cedar closed at 8:20am on 2026-12-03 on a forecast, with 0.047 in on the
// radar by then and 0.067 in more at 2-3pm — 0.114 in all told, but a window
// ending at 11:20am saw only the first part and called it "unexplained". 24 h
// matches WET_BY in drying-model.js, so the classifier and wasWetted() now
// agree on which rain belongs to a closure. Rain is still only what has been
// OBSERVED (the live path passes observed rows, never the forecast), so a
// closure ahead of the rain reads "unexplained" until the rain actually falls,
// then becomes a weather closure on the next hourly run.
export const RAIN_AFTER_CLOSE_H = 24;

// Past this, a closure is not a drying event whatever the weather did. Nothing
// in North Texas takes three weeks to dry; a trail still shut after that is
// closed for a reason the weather cannot explain — construction, a lease
// dispute, a bridge out. Several trails in this network have carried a Closed
// status since before the archive existed, with Trailforks dates as old as
// March 2026, and they must never enter a drying fit.
export const STALE_CLOSURE_DAYS = 21;

// The rain one hour actually delivered. `rain_hourly` is the source of record,
// merged onto the row as `rain_obs_in` + `rain_obs_source`: MRMS radar, or NBM
// for an hour MRMS was missed. The HRRR model's `precip_in` is only a fallback
// for hours rain_hourly does not cover at all — everything before the rain
// archive began on 2026-10-01. `rainSource()` reports which a window leaned on,
// so a fit can tell a radar-measured closure from a modelled one.
export function observedRain(r) {
  return r.rain_obs_in ?? r.precip_in ?? 0;
}

// Put each rain_hourly hour on its weather row as `rain_obs_in` +
// `rain_obs_source` (the fields closure-classify.js reads). Both tables key an
// hour by its END, so this is a straight join on (trail_key, hour_ts). A rain
// hour with no weather row still counts — it gets a row of its own. Lives here,
// beside observedRain(), because the Worker's live predictor needs it too and
// cannot import build-episodes.js (node:child_process); that file re-exports it.
export function mergeRain(weather, rain) {
  const byKey = new Map(weather.map((w) => [`${w.trail_key}|${w.hour_ts}`, w]));
  for (const r of rain) {
    const k = `${r.trail_key}|${r.hour_ts}`;
    const row = byKey.get(k);
    if (row) Object.assign(row, { rain_obs_in: r.rain_in, rain_obs_source: r.source });
    else {
      const added = { trail_key: r.trail_key, hour_ts: r.hour_ts, rain_obs_in: r.rain_in, rain_obs_source: r.source };
      byKey.set(k, added);
      weather.push(added);
    }
  }
  weather.sort((a, b) => (a.trail_key === b.trail_key ? a.hour_ts - b.hour_ts : a.trail_key < b.trail_key ? -1 : 1));
  return weather;
}

function hourSource(r) {
  if (r.rain_obs_in != null) return r.rain_obs_source || "mrms";
  return r.precip_in != null ? "hrrr" : null;
}

// "mrms" | "nbm" | "hrrr" when one source covers the whole window, "mixed" when
// it spans more than one, "none" when nothing does.
export function rainSource(rows, from, to) {
  const seen = new Set();
  for (const r of rows) {
    if (r.hour_ts < from || r.hour_ts >= to) continue;
    const s = hourSource(r);
    if (s) seen.add(s);
  }
  return seen.size === 0 ? "none" : seen.size === 1 ? [...seen][0] : "mixed";
}

function rainfall(rows, from, to) {
  return rows.reduce((a, r) => (r.hour_ts >= from && r.hour_ts < to ? a + observedRain(r) : a), 0);
}

// How much wetter the ground got before the closure, against its own baseline a
// week earlier. Absolute soil moisture is not comparable between trails — sand
// and clay sit at different resting values — but a RISE is.
export function soilRise(rows, at, lookbackH = WET_LOOKBACK_H) {
  const win = rows.filter((r) => r.hour_ts >= at - lookbackH * HOUR && r.hour_ts <= at)
    .map((r) => r.soil_moist_0_1).filter((v) => v != null);
  const base = rows.filter((r) => r.hour_ts >= at - 10 * 24 * HOUR && r.hour_ts < at - lookbackH * HOUR)
    .map((r) => r.soil_moist_0_1).filter((v) => v != null);
  if (!win.length || !base.length) return null;
  return Math.max(...win) - base.reduce((a, b) => a + b, 0) / base.length;
}

// The moment the ground last got wet — NOT the moment the trail closed.
//
// The drying clock does not start when a steward flips a switch, and it RESTARTS
// if it rains again mid-closure. Anchoring a prediction to closed_at quietly
// assumes the trail began drying the instant it shut, which is wrong whenever
// the rain continued afterwards — exactly the multi-day storm case where an
// accurate answer matters most.
export function lastWettingHour(rows, from, to) {
  let last = null;
  for (const r of rows) {
    if (r.hour_ts < from || r.hour_ts > to) continue;
    if (observedRain(r) >= 0.01) last = r.hour_ts;
  }
  return last;
}

// Trailforks' own action time when we have it at full precision, else when the
// scraper saw it. A 10-character reported_ts is day-granular (see history.js) and
// is deliberately NOT preferred — for a transition this archive actually watched,
// observed_at is the more precise of the two. Lives here, not in
// build-episodes.js, because the live predictor times closures the same way.
export function eventTime(row) {
  if (row.reported_ts && row.reported_ts.length > 10) return Date.parse(row.reported_ts) / 1000;
  return Date.parse(row.observed_at) / 1000;
}

// One formatter per zone, reused: see localHour() in drying-model.js for why.
const dowFmts = new Map();
export function localDow(ts, tz = "America/Chicago") {
  let fmt = dowFmts.get(tz);
  if (!fmt) dowFmts.set(tz, fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }));
  const d = fmt.format(new Date(ts * 1000));
  return { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[d];
}

export function knownNonWeather(trail, closedTs) {
  const list = trail?.knownNonWeatherClosures;
  if (!list?.length) return null;
  const day = new Date(closedTs * 1000).toISOString().slice(0, 10);
  const hit = list.find((c) => day >= c.from && (c.to === null || day <= c.to));
  return hit ? hit.reason : null;
}

// A scheduled closure does not begin at midnight. Big Cedar's SUNDAY closure was
// observed starting 11:28pm SATURDAY local — a steward shutting the gate before
// going to bed — and a bare weekday test called that Saturday, missed the
// schedule, and promoted a routine closure to the archive's only "usable drying
// event" with zero rainfall behind it. That is the precise corruption this whole
// classifier exists to prevent, so the window leads as well as trails.
//
// LEAD_GRACE_H is one-sided and small: it asks "is this closure the start of a
// scheduled day?", not "is it near one". Six hours reaches back across an
// evening without reaching back across an afternoon.
export const LEAD_GRACE_H = 6;

// A schedule is a list of local windows, { day, from, to }: weekday (0 = Sunday)
// and local hours, `to` past 24 running into the next day. Hours, not whole
// days, because Big Cedar is shut only until 1pm on Sunday — a whole-day
// schedule wrote off a rain closure at 3pm Sunday as routine — and its Monday
// closure runs to 1am Tuesday.
const localFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false
});
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function inScheduledClosure(trail, ts) {
  const windows = trail?.scheduledClosure?.windows;
  if (!windows?.length) return false;
  const p = Object.fromEntries(localFmt.formatToParts(new Date(ts * 1000)).map((x) => [x.type, x.value]));
  const dow = DOW[p.weekday];
  const hour = (Number(p.hour) % 24) + Number(p.minute) / 60;
  return windows.some((w) =>
    (w.day === dow && hour >= w.from && hour < w.to) ||
    (w.to > 24 && (w.day + 1) % 7 === dow && hour < w.to - 24));
}

// When the scheduled closure that `ts` begins ends — or null when `ts` neither
// falls inside a window nor leads into one within LEAD_GRACE_H. Windows sit on
// whole local hours, so once inside one the walk runs on top-of-hour steps.
export function scheduledReopen(trail, ts) {
  if (!trail?.scheduledClosure?.windows?.length) return null;
  let t = ts;
  while (!inScheduledClosure(trail, t)) {
    t = Math.floor(t / HOUR) * HOUR + HOUR;
    if (t > ts + LEAD_GRACE_H * HOUR) return null;
  }
  t = Math.floor(t / HOUR) * HOUR;
  for (let i = 0; i < 72 && inScheduledClosure(trail, t); i++) t += HOUR;
  return t;
}

// The first moment at or after `ts` the schedule lets the trail be open. A
// drying estimate landing on Monday means Tuesday 1am at Big Cedar.
export function pastSchedule(trail, ts) {
  return inScheduledClosure(trail, ts) ? scheduledReopen(trail, ts) : ts;
}

// Does a closure starting at `ts` belong to the schedule — inside a window, or
// shutting the gate the evening before one?
export function startsScheduledClosure(trail, ts) {
  return scheduledReopen(trail, ts) !== null;
}

/**
 * Classify a closure using only what is knowable AT CLOSURE TIME — no reopen.
 * That constraint is the point: a live predictor has no reopen to look at, and a
 * labeller that used one would be training on information prediction never has.
 *
 * Returns { category, predictable, reason, ... }. `predictable` is the gate:
 * only a weather closure gets a drying prediction. Everything else must decline
 * to answer rather than emit a date it cannot justify.
 */
export function classifyClosure(trail, closedTs, weatherRows = [], now = Date.now() / 1000) {
  const known = knownNonWeather(trail, closedTs);
  const rainFrom = closedTs - WET_LOOKBACK_H * HOUR;
  const rainTo = closedTs + RAIN_AFTER_CLOSE_H * HOUR;
  const rain = rainfall(weatherRows, rainFrom, rainTo);
  const rise = soilRise(weatherRows, closedTs);
  const wet = rain >= NO_RAIN_IN || (rise !== null && rise >= NO_SOIL_RISE);
  const base = {
    rain_72h: +rain.toFixed(3),
    rain_source: rainSource(weatherRows, rainFrom, rainTo),
    soil_rise: rise === null ? null : +rise.toFixed(3)
  };

  // Order matters. A recorded human cause outranks everything, because it is the
  // only input here that is actually ground truth rather than inference.
  if (known) {
    return { ...base, category: "known-non-weather", predictable: false, reason: known };
  }
  if (startsScheduledClosure(trail, closedTs)) {
    return { ...base, category: "scheduled", predictable: false,
      reason: "closed inside a standing scheduled-closure window; reopening is a calendar lookup, not a drying curve" };
  }
  if ((now - closedTs) / 86400 > STALE_CLOSURE_DAYS) {
    return { ...base, category: "stale", predictable: false,
      reason: `closed longer than ${STALE_CLOSURE_DAYS} days; nothing here takes that long to dry` };
  }
  if (!wet) {
    // The important refusal. No rain AND no soil-moisture rise means something
    // else shut this trail, and we do not know what — so we say so rather than
    // predicting a dry-out that was never happening.
    return { ...base, category: "unexplained", predictable: false,
      reason: "no rain and no soil-moisture rise before closing; cause unknown, so no drying prediction" };
  }
  // Rain and soil moisture disagreeing is still a weather closure — it is the
  // MAGNITUDE that is in doubt, not the fact. Flagged so a fit can down-weight
  // it rather than silently trusting the wrong column.
  const disputed = rain < NO_RAIN_IN && rise !== null && rise >= NO_SOIL_RISE;
  return {
    ...base,
    category: "weather",
    predictable: true,
    disputed,
    wetted_at: lastWettingHour(weatherRows, closedTs - WET_LOOKBACK_H * HOUR, now),
    reason: disputed
      ? "soil moisture rose but the rainfall column disagrees; treat the amount as uncertain"
      : "rain and/or soil moisture rose before closing"
  };
}

// A steward does not reopen at the stroke of midnight, so a scheduled closure
// spills past its own schedule: Big Cedar's Monday closure ends at 1:00am
// TUESDAY, and a strict "every hour is a scheduled day" test rejects it over
// that one hour. The trailing grace absorbs that overhang. It is deliberately
// one-sided — the closure must still START on a scheduled day — so a genuine
// weather closure that happens to begin on a Sunday and run to Thursday is not
// swallowed by it.
export const REOPEN_GRACE = 6 * 3600;

// Was this whole closure explained by the standing schedule?
//
// Unlike everything above it, this needs the REOPEN time, so it cannot run at
// closure time. It moved here from scripts/build-episodes.js when the reopening
// alerts needed it: that module imports node:child_process and can never be
// pulled into the Worker bundle, and a second copy is exactly the drift this
// file exists to prevent. build-episodes.js re-exports it for its own callers.
//
// This is the test that decides whether a reopening is worth an email. Big Cedar
// reopens on a schedule twice a week; mailing people about it would teach them
// that these alerts are noise.
export function scheduledOverlap(trail, closedTs, openedTs) {
  // Same leading window as the classifier: a closure that starts the evening
  // before a window (Big Cedar's real Saturday 11:28pm start of the Sunday
  // closure) is measured from the window it belongs to — scheduledReopen()
  // walks across the lead-in. It used not to, and returned 0 for that closure.
  const end = scheduledReopen(trail, closedTs);
  if (end === null) return 0;
  return openedTs - REOPEN_GRACE <= end ? 1 : 0;
}
