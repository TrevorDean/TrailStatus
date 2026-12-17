// Live reopening and closing predictions, written hourly to KV
// "trail_predictions" and served at GET /api/predictions.
//
// For every trailhead: run the drying model (drying-model.js) over the last ten
// days of observed rain and ET0, then on through a seven-day forecast, and read
// off when the bucket drains (a closed trail) or fills (an open one). The
// parameters are public/drying-params.js, fitted offline by
// scripts/fit-drying-model.js — nothing is learned here.
//
// Only a closure the weather caused gets a reopening time. The classifier
// (closure-classify.js) is the gate, the same one that labelled the training
// data: a scheduled closure, a known event, a stale closure or one the rain does
// not explain all get a `basis` saying why and no time. Declining is the right
// answer for those; a drying curve applied to a concert is confidently wrong.
//
// KV, not D1: the result is one small value replaced every hour, and D1's
// write quota is account-wide (CLAUDE.md, the 2026-09-04 outage). Reads were
// ~30k rows an hour from D1 until 2026-12-17, when the settled part of the ten
// days moved to a KV cache: now ~9k, plus the older read for long closures.

import { TRAILS } from "./public/trails.js";
import { DRYING_PARAMS } from "./public/drying-params.js";
import { fetchPredictionPayload, shapePredictionForecast, shapeForecastSnapshot } from "./public/weather.js";
import { isClosedStatus, isRideableStatus } from "./public/status-buckets.js";
import { classifyClosure, eventTime, mergeRain, scheduledReopen, pastSchedule, inScheduledClosure } from "./closure-classify.js";
import { simulate, predictReopen, predictClose, wasWetted, levelAt, snapToWindow, trailClose, wetUntil } from "./drying-model.js";

const HOUR = 3600;
// Per environment, because staging shares production's KV namespace: on
// 2026-10-13 one stray staging cron run (its trigger was still propagating
// after being removed) wrote 58 "no-data" predictions built from the staging
// database over production's. Staging sets PREDICTIONS_KEY in wrangler.toml.
const kvKey = (env) => env.PREDICTIONS_KEY || "trail_predictions";
const HISTORY_DAYS = 10;      // spin-up: a full bucket drains well inside this
const EVENTS_DAYS = 30;       // how far back to look for when a closure began
const CLOSE_HORIZON_H = 48;   // only warn about a closure this close
// Once per clock hour, on the first cron tick at least this far past the top of
// it. By then the hour that just ended is in rain_hourly (MRMS publishes ~4 min
// after the hour and the :05 tick writes it). This replaced a "55 minutes since
// the last run" guard on 2026-12-17, which on a 5-minute cron crept a tick
// earlier every hour and ran ~28 times a day instead of 24.
const RUN_AFTER_S = 8 * 60;
// Observed rows older than this are final: the weather archive's catch-up
// reaches 48 h back and the NBM rain fill 46 h, and neither ever goes further.
// Rows past it are kept in KV between runs (see OBS_CACHE below), so each run
// reads only the newest three days from D1 instead of all ten.
const SETTLED_H = 72;
const SOIL_BASELINE = (72 + 10 * 24) * HOUR; // classifyClosure's look-back + soilRise's baseline

// The moment each trail's CURRENT closure began: the first closed status after
// its last rideable one. null when it is not closed, or when the closure is
// older than the events read — too old to be a drying event anyway.
//
// A closure first seen as a first-ever observation, or as a closed-to-closed
// change (Closed → Wet) with no rideable status before it in the window, began
// at some unknown earlier time, and is null rather than timed from when we
// happened to see it.
export function closureStarts(events) {
  const starts = {};
  for (const e of events) {
    if (!isClosedStatus(e.status)) {
      delete starts[e.trail_key];
    } else if (!(e.trail_key in starts)) {
      const knownStart = e.prev_status !== null && !isClosedStatus(e.prev_status);
      starts[e.trail_key] = knownStart ? eventTime(e) : null;
    }
  }
  return starts;
}

// The first forecast closure that matters. A crossing inside a scheduled window
// is moot — the trail is shut then anyway — unless the bucket is still over
// `close` when the window ends, in which case that is when it fails to reopen.
function closeOutsideSchedule(trail, series, now, params) {
  for (let from = now, i = 0; i < 10; i++) {
    const close = predictClose(series, from, params, trail);
    if (close === null || !inScheduledClosure(trail, close)) return close;
    const end = scheduledReopen(trail, close);
    if ((levelAt(series, end) ?? 0) >= trailClose(trail, params)) return end;
    from = end;
  }
  return null;
}

// One trail's prediction. Pure, so verify/ can drive it with synthetic rows.
export function predictTrail(trail, status, closedTs, observed, forecast, now, params = DRYING_PARAMS) {
  if (!observed.length) return { basis: "no-data" };
  const lastObs = observed[observed.length - 1].hour_ts;
  const rows = observed.concat((forecast || []).filter((r) => r.hour_ts > lastObs));
  const series = simulate(rows, trail, params);
  const w = +(levelAt(series, now) ?? 0).toFixed(3);

  if (isClosedStatus(status)) {
    if (closedTs == null) return { basis: "unknown-start", w };
    let cls = classifyClosure(trail, closedTs, observed, now);
    // A scheduled closure reopens when its window ends — unless the trail will
    // be too wet by then, or already is still shut past it. Either way the
    // question becomes a drying one, timed from the window's end: the rain that
    // fell during Big Cedar's Monday closure decides whether it opens Tuesday.
    if (cls.category === "scheduled") {
      const end = scheduledReopen(trail, closedTs);
      if (end > now && (levelAt(series, end) ?? 0) < trailClose(trail, params)) return { basis: "scheduled", reopenAt: end, w };
      if (end <= now) cls = classifyClosure(trail, end, observed, now);
      else cls = { predictable: true };
      closedTs = end;
    }
    if (!cls.predictable) return { basis: cls.category, w };
    if (!wasWetted(series, closedTs, params)) return { basis: "unexplained", w };
    let reopen = predictReopen(series, closedTs, params, trail);
    if (reopen === null) return { basis: "weather", reopenAfter: rows[rows.length - 1].hour_ts, w };
    reopen = pastSchedule(trail, reopen);
    // The bucket has already drained but the steward has not reopened yet:
    // "any time now", pinned to the next steward window rather than the past —
    // but only within the model's own error band. Past that, the drying model
    // no longer explains why the trail is shut (Fossil Creek was still closed a
    // week after its bucket emptied), so it says nothing rather than repeating
    // "any time now" for days.
    if (reopen <= now) {
      if (now - reopen > params.bandHours * HOUR) return { basis: "overdue", w };
      return { basis: "weather", reopenAt: pastSchedule(trail, snapToWindow(now + HOUR, params.reopenWindow)), overdue: true, w };
    }
    return { basis: "weather", reopenAt: reopen, w };
  }

  if (isRideableStatus(status)) {
    // An all-weather trail does not close for rain by design (Oak Cliff's rocky
    // ground rides fine after a storm, the owner's call 2026-12-09), so a close
    // warning there can only ever be a false alarm.
    if (trail.allWeather) return { basis: "all-weather", w };
    // A trail whose steward never posts closures (fitted: crossed the close line
    // in 3+ storms, never once closed on Trailforks) stays "Open" through every
    // storm — which does not make it dry. No close warning, since it will not
    // close; instead, while the bucket says it would be shut if it were stewarded
    // like the rest, say it is probably muddy and until when (the owner's call,
    // 2026-12-09). Not logged: there is no steward decision to grade it against.
    if (params.neverCloses?.includes(trail.key)) {
      const wet = wetUntil(series, now, params, trail);
      if (!wet.wet) return { basis: "never-closes", w };
      return wet.until
        ? { basis: "muddy", muddyUntil: wet.until, w }
        : { basis: "muddy", muddyAfter: rows[rows.length - 1].hour_ts, w };
    }
    const close = closeOutsideSchedule(trail, series, now, params);
    if (close !== null && close - now <= CLOSE_HORIZON_H * HOUR) return { basis: "forecast", closeAt: close, w };
    return { basis: "open", w };
  }
  return { basis: "unknown-status" };
}

// Whether this cron tick should run the predictions. Pure (verify/).
export function predictionsDue(updatedAt, now) {
  if (!updatedAt) return true;
  const hourStart = Math.floor(now / HOUR) * HOUR;
  if (now - hourStart < RUN_AFTER_S) return false;
  return Date.parse(updatedAt) / 1000 < hourStart + RUN_AFTER_S;
}

// --- The observed-rows cache -------------------------------------------------
// Every run needs the last ten days of weather_hourly and rain_hourly for all 58
// trails, ~28k rows, and before 2026-12-17 read all of them from D1 every hour:
// ~0.7M of a normal day's ~1.5M D1 reads. Rows older than SETTLED_H never change
// (nothing writes that far back except a hand-run backfill — delete this KV key
// after one), so each run now stores them in KV and the next reads only the
// newer ones from D1. The model sees exactly the rows it saw before; only where
// the old ones come from has changed. Anything wrong with the cache — missing,
// unreadable, another version, or too old to reach the window — means a full
// read from D1, which is the old behaviour.
const OBS_CACHE_VERSION = 1;
const obsKey = (env) => `${kvKey(env)}_obs`;

// Compact: per trail, rows as arrays. Numbers survive a JSON round trip exactly.
export function packObservations(weather, rain, from, until) {
  const w = {}, r = {};
  for (const x of weather) {
    if (x.hour_ts >= from && x.hour_ts < until) (w[x.trail_key] ||= []).push([x.hour_ts, x.precip_in, x.et0_in, x.soil_moist_0_1]);
  }
  for (const x of rain) {
    if (x.hour_ts >= from && x.hour_ts < until) (r[x.trail_key] ||= []).push([x.hour_ts, x.rain_in, x.source]);
  }
  return { v: OBS_CACHE_VERSION, from, until, w, r };
}

export function unpackObservations(cache, from) {
  const weather = [], rain = [];
  for (const [trail_key, rows] of Object.entries(cache.w)) {
    for (const [hour_ts, precip_in, et0_in, soil_moist_0_1] of rows) {
      if (hour_ts >= from) weather.push({ trail_key, hour_ts, precip_in, et0_in, soil_moist_0_1 });
    }
  }
  for (const [trail_key, rows] of Object.entries(cache.r)) {
    for (const [hour_ts, rain_in, source] of rows) {
      if (hour_ts >= from) rain.push({ trail_key, hour_ts, rain_in, source });
    }
  }
  return { weather, rain };
}

// Where this run's D1 read must start: the cache's end when it covers `since`
// onward, else `since` itself (a full read).
export function freshReadFrom(cache, since, now) {
  const ok = cache && cache.v === OBS_CACHE_VERSION && cache.w && cache.r &&
    cache.from <= since && cache.until > since && cache.until <= now - SETTLED_H * HOUR;
  return ok ? cache.until : since;
}

export async function recordPredictions(env, now = Date.now() / 1000) {
  if (!env.TRAIL_CACHE || !env.TRAIL_HISTORY) return { skipped: "no bindings" };
  const existing = await env.TRAIL_CACHE.get(kvKey(env), { type: "json" });
  if (!predictionsDue(existing?.updatedAt, now)) return { skipped: "ran this hour" };

  const db = env.TRAIL_HISTORY;
  const eventsSince = new Date((now - EVENTS_DAYS * 24 * HOUR) * 1000).toISOString();
  const [state, events] = await Promise.all([
    db.prepare("SELECT trail_key, status FROM trail_state").all(),
    db.prepare("SELECT trail_key, prev_status, status, reported_ts, observed_at FROM status_events WHERE observed_at >= ? ORDER BY trail_key, observed_at").bind(eventsSince).all()
  ]);
  const statusOf = Object.fromEntries((state.results || []).map((s) => [s.trail_key, s.status]));
  const starts = closureStarts(events.results || []);

  // Ten days covers every open trail. A closed one needs its rows back past the
  // closure — the classifier looks 72 h before it, and the soil baseline ten
  // days before that — so the few trails closed longer get one more read,
  // reaching from their own closure. Without it, a trail still shut from the
  // Oct 1 storm read as "unexplained": the rain had slid out of the window.
  const since = Math.floor(now - HISTORY_DAYS * 24 * HOUR);
  const older = Object.entries(starts)
    .filter(([key, ts]) => ts != null && isClosedStatus(statusOf[key]) && ts - SOIL_BASELINE < since);
  const olderSince = older.length ? Math.floor(Math.min(...older.map(([, ts]) => ts)) - SOIL_BASELINE) : null;
  const olderKeys = older.map(([key]) => key);
  const inKeys = olderKeys.map(() => "?").join(",");
  // rain_hourly's only index is its (trail_key, hour_ts) primary key, so a bare
  // `hour_ts >= ?` scans the whole, ever-growing table. Naming every key turns
  // it into 58 range seeks — measured 2026-10-13: 14k rows read instead of 19k,
  // and flat from here on rather than rising by 1,400 a day. 58 keys + 1 is 59
  // bound parameters; D1 caps a statement at 100, so past ~99 trails this needs
  // splitting.
  // weather_hourly is read the same way since idx_weather_hour was dropped
  // (migrations/0006): a bare `hour_ts >= ?` there would now scan the whole
  // table, ~6M rows a day.
  const allKeys = TRAILS.map((t) => t.key);
  const allIn = allKeys.map(() => "?").join(",");
  let cache = null;
  try {
    cache = await env.TRAIL_CACHE.get(obsKey(env), { type: "json" });
  } catch (error) {
    console.error(`observation cache unreadable, reading D1 in full: ${error.message}`);
  }
  const freshFrom = freshReadFrom(cache, since, now);
  const cached = freshFrom > since ? unpackObservations(cache, since) : { weather: [], rain: [] };
  const [weatherFresh, rainFresh, weatherOld, rainOld, fetched] = await Promise.all([
    db.prepare(`SELECT trail_key, hour_ts, precip_in, et0_in, soil_moist_0_1 FROM weather_hourly WHERE trail_key IN (${allIn}) AND hour_ts >= ?`).bind(...allKeys, freshFrom).all(),
    db.prepare(`SELECT trail_key, hour_ts, rain_in, source FROM rain_hourly WHERE trail_key IN (${allIn}) AND hour_ts >= ?`).bind(...allKeys, freshFrom).all(),
    olderKeys.length
      ? db.prepare(`SELECT trail_key, hour_ts, precip_in, et0_in, soil_moist_0_1 FROM weather_hourly WHERE trail_key IN (${inKeys}) AND hour_ts >= ? AND hour_ts < ?`).bind(...olderKeys, olderSince, since).all()
      : { results: [] },
    olderKeys.length
      ? db.prepare(`SELECT trail_key, hour_ts, rain_in, source FROM rain_hourly WHERE trail_key IN (${inKeys}) AND hour_ts >= ? AND hour_ts < ?`).bind(...olderKeys, olderSince, since).all()
      : { results: [] },
    fetchPredictionPayload()
  ]);
  const forecast = shapePredictionForecast(fetched.payload, fetched.groups);
  const weather = [...cached.weather, ...(weatherFresh.results || [])];
  const rain = [...cached.rain, ...(rainFresh.results || [])];
  // Built before mergeRain, which adds fields to the weather rows in place.
  const settled = Math.floor((now - SETTLED_H * HOUR) / HOUR) * HOUR;
  const nextCache = freshFrom === since || settled > cache.until ? packObservations(weather, rain, since, settled) : null;

  const rows = mergeRain(
    [...(weatherOld.results || []), ...weather],
    [...(rainOld.results || []), ...rain]
  );
  const byTrail = {};
  for (const r of rows) (byTrail[r.trail_key] ||= []).push(r);

  const predictions = {};
  for (const trail of TRAILS) {
    const p = predictTrail(trail, statusOf[trail.key], starts[trail.key] ?? null,
      byTrail[trail.key] || [], forecast[trail.key], now);
    predictions[trail.key] = p;
  }

  await env.TRAIL_CACHE.put(kvKey(env), JSON.stringify({
    updatedAt: new Date(now * 1000).toISOString(),
    fittedAt: DRYING_PARAMS.fittedAt,
    variant: DRYING_PARAMS.variant,
    bandHours: DRYING_PARAMS.bandHours,
    predictions
  }));

  // After the estimates are out, and swallowing its own failure: a cache that
  // was not written only means the next run reads D1 in full.
  if (nextCache) {
    try {
      await env.TRAIL_CACHE.put(obsKey(env), JSON.stringify(nextCache));
    } catch (error) {
      console.error(`observation cache not written: ${error.message}`);
    }
  }

  // After the KV write, and swallowing its own failure: the log exists to grade
  // the estimates, and must never cost visitors the estimates themselves.
  let logged = 0;
  try {
    logged = await logPredictions(db, logRows(predictions, statusOf, now));
  } catch (error) {
    console.error(`prediction log failed: ${error.message}`);
  }
  // Last, and swallowing its own failure, for the same reason.
  let snapshot;
  try {
    snapshot = await maybeSnapshotForecast(db, fetched.payload, fetched.groups, now);
  } catch (error) {
    console.error(`forecast snapshot failed: ${error.message}`);
    snapshot = { failed: error.message };
  }
  return {
    written: Object.keys(predictions).length, logged, snapshot,
    d1RowsRead: (weatherFresh.results?.length || 0) + (rainFresh.results?.length || 0),
    cachedRows: cached.weather.length + cached.rain.length
  };
}

// One forecast snapshot a day, taken by the first run at or after 12:00 UTC (6
// or 7 AM Central, the forecast a rider checks before going out). A fixed hour
// rather than "24 h after the last one", which drifts later every day by however
// late each hourly run lands. Pure: returns the UTC time the current day's
// snapshot is due, and whether the newest stored one already covers it.
export const SNAPSHOT_UTC_HOUR = 12;
export function snapshotDue(newestTs, now) {
  let due = Math.floor(now / 86400) * 86400 + SNAPSHOT_UTC_HOUR * HOUR;
  if (now < due) due -= 86400;
  return newestTs == null || newestTs < due;
}

async function maybeSnapshotForecast(db, payload, groups, now) {
  // ONE trail's newest snapshot, through the (trail_key, snapshot_ts) primary
  // key — a few rows read. MAX over the whole table has no index to use and
  // cost 161k reads a day before 2026-12-12. Every snapshot is written for all
  // trails in one batch, so one trail's newest is the table's newest.
  const recent = await db
    .prepare("SELECT MAX(snapshot_ts) AS s FROM forecast_snapshots WHERE trail_key = ?")
    .bind(TRAILS[0].key)
    .first();
  if (!snapshotDue(recent?.s ?? null, now)) return { skipped: "taken today" };

  const snapshotTs = Math.floor(now);
  const rows = shapeForecastSnapshot(payload, groups, snapshotTs, Math.floor(now / HOUR) * HOUR);
  // One db.batch(), one implicit transaction: a snapshot lands for every trail
  // or for none, which is what lets the guard above read a single trail.
  await db.batch(rows.map((r) => db.prepare(
    "INSERT OR REPLACE INTO forecast_snapshots (trail_key, snapshot_ts, horizon_ts, precip_json, pop_json, et0_json) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(...r)));
  return { written: rows.length, hours: JSON.parse(rows[0][3]).length };
}

// The prediction_log rows for one run (migrations/0005_prediction_log.sql):
// only entries carrying a time — what the site can actually show.
export function logRows(predictions, statusOf, now) {
  const madeAt = Math.floor(now);
  return Object.entries(predictions)
    .filter(([, p]) => p.reopenAt != null || p.reopenAfter != null || p.closeAt != null)
    .map(([key, p]) => [key, madeAt, p.basis, statusOf[key] ?? null,
      p.reopenAt ?? null, p.reopenAfter ?? null, p.closeAt ?? null, p.overdue ? 1 : 0, p.w ?? null]);
}

// D1 caps a statement at 100 bound parameters: 9 columns is 11 rows apiece.
const LOG_COLUMNS = ["trail_key", "made_at", "basis", "status", "reopen_at", "reopen_after", "close_at", "overdue", "w"];
const LOG_CHUNK = Math.floor(100 / LOG_COLUMNS.length);

async function logPredictions(db, rows) {
  if (!rows.length) return 0;
  const tuple = `(${LOG_COLUMNS.map(() => "?").join(",")})`;
  const statements = [];
  for (let i = 0; i < rows.length; i += LOG_CHUNK) {
    const chunk = rows.slice(i, i + LOG_CHUNK);
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO prediction_log (${LOG_COLUMNS.join(",")}) VALUES ${chunk.map(() => tuple).join(",")}`
    ).bind(...chunk.flat()));
  }
  await db.batch(statements);
  return rows.length;
}

export async function handlePredictions(env) {
  const data = env.TRAIL_CACHE ? await env.TRAIL_CACHE.get(kvKey(env), { type: "json" }) : null;
  return Response.json(data || { updatedAt: null, predictions: {} }, {
    headers: { "Cache-Control": "public, max-age=300" }
  });
}
