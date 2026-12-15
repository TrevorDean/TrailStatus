// The drying model: one water bucket per trail, filled by rain and emptied by
// drying, that says when a closed trail should reopen and when an open one is
// about to close.
//
//   W ← min(cap, max(0, W + rain − k · dry))      every hour
//   closes when W ≥ close        reopens when W ≤ open
//
// `rain` is observedRain() (MRMS radar, NBM fill, HRRR before 2026-10-01) — the
// one accessor, imported rather than restated. `dry` is one of two variants, and
// scripts/fit-drying-model.js keeps whichever predicts the real reopenings
// better:
//   "et0"  — et0_in, FAO reference evapotranspiration in inches. Already folds
//            temperature, humidity, wind and sun into one number, and shares
//            rain's unit, so the bucket is a plain water balance.
//   "temp" — degree-hours above a base temperature. Simpler, but blind to the
//            cloudy, humid days after a storm, when nothing dries.
//
// Few parameters on purpose. Every trail in the region sees the same storm, so
// the archive holds a handful of independent events, not hundreds (CLAUDE.md,
// "Expect the model to be a year away"). Drying rate `k` is per soil
// hydrologic group, with a per-trail multiplier shrunk toward 1; `cap` stops a
// 4-inch storm counting four times a 1-inch one, because the ground saturates
// and the rest runs off.
//
// Pure — no D1, no fetch, no Node imports — so the Worker can bundle it and the
// fit script, the live predictor and verify/ all run the identical code.

import { observedRain } from "./closure-classify.js";

const HOUR = 3600;

// Inches of "drying" per degree-hour above the base. Only fixes the scale so a
// fitted `k` lands near 1 for both variants; any constant would do.
const TEMP_SCALE = 0.0005;

export function dryAmount(row, params) {
  if (params.variant === "temp") {
    if (row.temp_f == null) return 0;
    return Math.max(0, row.temp_f - params.tBase) * TEMP_SCALE;
  }
  return row.et0_in ?? 0;
}

// The drying rate for one trail: its soil group's rate times its own fitted
// multiplier, times any hand-set `dryingMult` on its trails.js entry. A trail
// with no fitted multiplier, or a group with no fitted rate, falls back to the
// pooled value rather than to nothing.
//
// `dryingMult` is the owner's local knowledge, for a trail the fit cannot learn:
// one whose steward never posts closures has no reopenings to fit against
// (Red Kane Park, 2× — "dries more quickly than others in the region",
// 2026-12-15). On a trail WITH closures the fit would simply learn around it.
export function trailRate(trail, params) {
  const group = params.k[trail?.hydGroup] ?? params.kAll;
  const mult = params.trailMult?.[trail?.key] ?? 1;
  return group * mult * (trail?.dryingMult ?? 1);
}

// How wet this trail must get before its steward closes it: its own fitted line
// where the fit found one (enough closures to trust it, and it won the practice
// test), else the shared `close`.
export function trailClose(trail, params) {
  return params.trailClose?.[trail?.key] ?? params.close;
}

// Hours between the bucket draining and this steward reopening — re-inspection
// is a person's schedule, not the soil's. Per trail where fitted, else the
// shared `delay`, else none (params files from before 2026-12-09).
export function trailDelay(trail, params) {
  return params.trailDelay?.[trail?.key] ?? params.delay ?? 0;
}

// Steps the bucket through `rows` (sorted by hour_ts, one trail). Returns every
// hour's level, so a caller can read the level at any moment or scan forward.
// An hour the archive is missing contributes nothing — neither rain nor drying —
// rather than an invented value.
export function simulate(rows, trail, params, w0 = 0) {
  const k = trailRate(trail, params);
  let w = w0;
  const out = [];
  for (const r of rows) {
    w = Math.min(params.cap, Math.max(0, w + observedRain(r) - k * dryAmount(r, params)));
    out.push({ hour_ts: r.hour_ts, w });
  }
  return out;
}

export function levelAt(series, ts) {
  let level = null;
  for (const p of series) {
    if (p.hour_ts > ts) break;
    level = p.w;
  }
  return level;
}

// Stewards reopen in daylight, after walking the trail. A bucket that drains at
// 3am does not mean a 3am reopening; it means the first check after it. The
// window is local time, learned from the archive by the fit.
//
// One formatter per time zone, built once. Constructing an Intl.DateTimeFormat
// per call holds ~16 KB outside the JS heap that GC does not reclaim promptly
// (Node 26.3: 300k calls = 4.8 GB RSS), and the fit calls this millions of times —
// on 2026-12-09 it filled WSL's 15 GB + swap and stalled.
const hourFmts = new Map();
export function localHour(ts, tz = "America/Chicago") {
  let fmt = hourFmts.get(tz);
  if (!fmt) hourFmts.set(tz, fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hour12: false }));
  return Number(fmt.format(new Date(ts * 1000))) % 24;
}

export function snapToWindow(ts, window) {
  if (!window) return ts;
  let t = ts;
  for (let i = 0; i < 48; i++) {
    const h = localHour(t);
    if (h >= window.from && h < window.to) return t;
    t = Math.floor(t / HOUR) * HOUR + HOUR;
  }
  return ts;
}

// When will this closed trail reopen? `series` is simulate()'s output over the
// observed hours and then the forecast hours, in order. The answer is the first
// hour after `closedTs` at which the bucket has drained to `open`, snapped to
// the steward's daylight window. null when it never drains within the series —
// the forecast simply does not reach far enough to say.
//
// The bucket must have been wet first. Stewards close ahead of the rain, so at
// closedTs the bucket can still be empty, and "first hour it is below `open`"
// would answer "immediately" for a trail about to take two inches. Wetness is
// looked for from LOOKBACK before the closure, so a storm that is already over
// when the gate shuts still counts. A bucket that never got wet at all — the
// rain stayed below `open` — gets NO prediction, and neither does one whose
// rain has not arrived within WET_BY of the closure. The rain does not explain
// such a closure, so the model has nothing to say about it: Sister Grove shut on
// 2026-09-28, two days before any rain, and stayed shut 277 h. Guessing "reopens
// now" was 270 h wrong, and attributing a later storm instead predicted
// Waterloo's dry 2026-09-20 closure to last until the Oct 1 storm drained.
const LOOKBACK = 72 * HOUR;
const WET_BY = 24 * HOUR;

// Did the rain explain this closure — was the bucket above `open` at some point
// from LOOKBACK before it to WET_BY after it?
export function wasWetted(series, closedTs, params) {
  return series.some((p) =>
    p.hour_ts >= closedTs - LOOKBACK && p.hour_ts <= closedTs + WET_BY && p.w > params.open);
}

// The hour the bucket drains to `open` after the closure — the soil's answer,
// before any steward delay or daylight window. null as for predictReopen().
export function drainTime(series, closedTs, params) {
  if (!wasWetted(series, closedTs, params)) return null;
  let wet = false;
  for (const p of series) {
    if (p.hour_ts < closedTs - LOOKBACK) continue;
    if (p.w > params.open) wet = true;
    if (p.hour_ts <= closedTs) continue;
    if (wet && p.w <= params.open) return p.hour_ts;
  }
  return null;
}

export function predictReopen(series, closedTs, params, trail) {
  const drained = drainTime(series, closedTs, params);
  if (drained === null) return null;
  return snapToWindow(drained + trailDelay(trail, params) * HOUR, params.reopenWindow);
}

// Will this open trail close? The first hour after `fromTs` where the bucket
// RISES through the trail's close line, or null. A crossing, not a level: a
// trail the steward has already reopened while the model still reads it wet is
// not "about to close". Forecast rain is weighted by its probability by the
// caller, so a 30% chance of an inch counts as 0.3 in, not a closure.
export function predictClose(series, fromTs, params, trail) {
  const line = trailClose(trail, params);
  let prev = null;
  for (const p of series) {
    if (p.hour_ts > fromTs && prev !== null && prev < line && p.w >= line) return p.hour_ts;
    prev = p.w;
  }
  return null;
}

// For a trail whose steward never posts closures: is it wet enough right now
// that it WOULD be closed if it were stewarded like the rest — and until when?
// Wet from the hour the bucket rises through the close line until it drains to
// `open` (the same two lines that close and reopen every other trail; no steward
// delay, since there is no steward decision here). `until` is null when the
// series ends first: the forecast does not reach far enough to say.
export function wetUntil(series, now, params, trail) {
  const line = trailClose(trail, params);
  let wet = false, prev = null;
  for (const p of series) {
    if (p.hour_ts > now) {
      if (!wet) return { wet: false, until: null };
      if (p.w <= params.open) return { wet: true, until: p.hour_ts };
      continue;
    }
    if (prev !== null && prev < line && p.w >= line) wet = true;
    else if (p.w <= params.open) wet = false;
    prev = p.w;
  }
  return { wet, until: null };
}
