// Fits the drying model (../drying-model.js) to the closures the archive has
// actually seen, and reports how well it does — read-only, like
// build-episodes.js, until --write.
//
//   node scripts/fit-drying-model.js --remote          # fit + report, writes nothing
//   node scripts/fit-drying-model.js --remote --write  # ...and emit public/drying-params.js
//   node scripts/fit-drying-model.js --from a.json     # fit a saved loadArchive() dump
//   node scripts/fit-drying-model.js --db restored.sqlite  # fit a restored backup (scripts/verify-backup.sh)
//   ... --write --close 0.206                          # override the fitted close line
//   ... --window 5-23                                  # override the learned steward window (local hours)
//
// Two drying variants are fitted side by side — ET0 and average temperature —
// and the one with the lower LEAVE-ONE-TRAIL-OUT error wins. That error is the
// honest number: it predicts each trail with parameters fitted without it, which
// is the position every trail is in before its own history accumulates.
// In-sample error, with each trail's own multiplier, is printed too, but it is
// flattering by construction and is never used to choose.
//
// The backtest drains the bucket with OBSERVED weather after the closure, where
// the live site has only a forecast, so live error will be somewhat worse. The
// forecast_snapshots table is what an honest forecast-vintage backtest needs,
// once it holds enough storms.
//
// Re-run after every storm. The first fit (2026-10-13) rests on essentially one
// event, the Oct 1 storm, and its parameters should be read that way.

import { readFileSync, writeFileSync } from "node:fs";
import { TRAILS } from "../public/trails.js";
import { loadArchive, deriveEpisodes } from "./build-episodes.js";
import { simulate, predictReopen, wasWetted, levelAt, localHour, drainTime, snapToWindow } from "../drying-model.js";
import { CLOSE_LEAD_H, RAIN_AFTER_CLOSE_H, classifyClosure, inScheduledClosure, eventTime } from "../closure-classify.js";
import { stormStarts, stormOf } from "./storms.js";
import { isClosedStatus } from "../public/status-buckets.js";

const HOUR = 3600;
const SPIN_UP = 14 * 24 * HOUR;   // bucket starts empty this long before a closure
const HORIZON = 21 * 24 * HOUR;   // ...and is watched this long after it
const MISS_H = 240;               // error charged when the bucket never drains
const GROUPS = ["A", "B", "C", "D"];
const K_GRID = Array.from({ length: 41 }, (_, i) => +(0.1 * Math.pow(10, i / 20)).toFixed(4)); // 0.1 … 10
const CAP_GRID = [1, 1.5, 2, 2.5, 3, 4, 6, 99];
const OPEN_GRID = [0.01, 0.03, 0.05, 0.1];
const SHRINK = 1; // pseudo-events pulling a trail's multiplier toward 1

const meta = Object.fromEntries(TRAILS.map((t) => [t.key, t]));

function windowRows(rows, from, to) {
  return rows.filter((r) => r.hour_ts >= from && r.hour_ts <= to);
}

// Signed error in hours: positive = predicted too late. A closure the rain does
// not explain gets no prediction (see predictReopen) and is scored separately as
// "declined", never as an error; one that was wet but never drained within the
// horizon is charged MISS_H.
function episodeError(ep, rows, params, trail = meta[ep.trail_key]) {
  if (!isWetted(ep, rows, params, trail)) return null;
  const series = simulate(rows, trail, params);
  const predicted = predictReopen(series, ep.closed_ts, params, trail);
  if (predicted === null) return MISS_H;
  return (predicted - ep.opened_ts) / HOUR;
}

// Whether the rain explains this closure at all — judged with the pooled rate,
// not the candidate one, so the set of scored episodes does not shift while k is
// being searched (a fit could otherwise "improve" by declining its worst cases).
const wettedCache = new Map();
function isWetted(ep, rows, params, trail) {
  const id = `${ep.trail_key}|${ep.closed_ts}|${params.variant}|${params.tBase}|${params.cap}|${params.open}`;
  if (!wettedCache.has(id)) {
    const series = simulate(rows, trail, { ...params, k: {}, kAll: 1, trailMult: {} });
    wettedCache.set(id, wasWetted(series, ep.closed_ts, params));
  }
  return wettedCache.get(id);
}

const scored = (errs) => errs.filter((x) => x !== null);

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const pct = (xs, q) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const mae = (errs) => (errs.length ? mean(errs.map(Math.abs)) : Infinity);

// Best single rate for a set of episodes, everything else held fixed.
function bestK(eps, rowsFor, base) {
  let best = { k: 1, err: Infinity };
  for (const k of K_GRID) {
    const params = { ...base, k: {}, kAll: k, trailMult: {} };
    const err = mae(scored(eps.map((e) => episodeError(e, rowsFor(e), params))));
    if (err < best.err) best = { k, err };
  }
  return best.k;
}

// Group rates, falling back to the pooled rate for a group with no episodes.
function fitRates(eps, rowsFor, base) {
  const kAll = bestK(eps, rowsFor, base);
  const k = {};
  for (const g of GROUPS) {
    const mine = eps.filter((e) => meta[e.trail_key]?.hydGroup === g);
    k[g] = mine.length ? bestK(mine, rowsFor, base) : kAll;
  }
  return { kAll, k };
}

// Each trail's own multiplier, shrunk toward 1 in log space by SHRINK
// pseudo-events — with one event apiece, the raw fit would simply memorise it.
function fitMultipliers(eps, rowsFor, params) {
  const trailMult = {};
  const byTrail = {};
  for (const e of eps) (byTrail[e.trail_key] ||= []).push(e);
  for (const [key, mine] of Object.entries(byTrail)) {
    let best = { m: 1, err: Infinity };
    for (let i = -20; i <= 20; i++) {
      const m = Math.pow(10, i / 20);
      const p = { ...params, trailMult: { [key]: m } };
      const err = mae(scored(mine.map((e) => episodeError(e, rowsFor(e), p))));
      if (err < best.err) best = { m, err };
    }
    const n = mine.length;
    trailMult[key] = +Math.exp((n / (n + SHRINK)) * Math.log(best.m)).toFixed(3);
  }
  return trailMult;
}

function fitVariant(eps, rowsFor, variant, tBase, reopenWindow) {
  let best = null;
  for (const cap of CAP_GRID) {
    for (const open of OPEN_GRID) {
      const base = { variant, tBase, cap, open, reopenWindow };
      const { kAll, k } = fitRates(eps, rowsFor, base);
      const params = { ...base, kAll, k, trailMult: {} };
      const err = mae(scored(eps.map((e) => episodeError(e, rowsFor(e), params))));
      if (!best || err < best.err) best = { params, err };
    }
  }
  const params = best.params;

  // Leave one trail out: refit the rates without it, predict it with no
  // multiplier of its own. cap/open stay at the full-data values — refitting
  // those per fold costs 32x the time and moves them very little.
  const loto = [];
  for (const key of [...new Set(eps.map((e) => e.trail_key))]) {
    const rest = eps.filter((e) => e.trail_key !== key);
    const { kAll, k } = fitRates(rest, rowsFor, params);
    const p = { ...params, kAll, k, trailMult: {} };
    for (const e of eps.filter((x) => x.trail_key === key)) loto.push({ e, err: episodeError(e, rowsFor(e), p) });
  }

  params.trailMult = fitMultipliers(eps, rowsFor, params);
  const inSample = eps.map((e) => ({ e, err: episodeError(e, rowsFor(e), params) }));
  return { params, loto, inSample };
}

function summary(rows) {
  const errs = scored(rows.map((r) => r.err));
  return {
    n: errs.length,
    declined: rows.length - errs.length,
    mae: +mae(errs).toFixed(1),
    median_abs: +median(errs.map(Math.abs)).toFixed(1),
    p80_abs: +pct(errs.map(Math.abs), 0.8).toFixed(1),
    bias: +mean(errs).toFixed(1)
  };
}

// The steward's reopening window, local time: the middle 90% of observed
// reopenings, widened to whole hours.
function learnWindow(eps) {
  const hours = eps.map((e) => localHour(e.opened_ts));
  return { from: pct(hours, 0.05), to: Math.min(24, pct(hours, 0.95) + 1) };
}

// How full was the bucket when stewards closed? Read CLOSE_LEAD_H (3 h) after
// the closure, because closures lead the rain. (The classifier's own rain
// window is longer — RAIN_AFTER_CLOSE_H — and deliberately separate.)
function closeLevels(eps, rowsFor, params) {
  return eps.map((e) => {
    const series = simulate(rowsFor(e), meta[e.trail_key], params);
    return { e, w: levelAt(series, e.closed_ts + CLOSE_LEAD_H * HOUR) ?? 0 };
  });
}

// ======================================================================
// Per-trail model, and the practice test that decides whether it ships
// (2026-12-09, the owner's call: four soil groups are too coarse — shade,
// slope, drainage and each steward's habits make every trail its own).
//
// Each trail gets three numbers: a drying-speed multiplier, a steward delay
// (hours from "drained" to "reopened"), and its own close line. With 1–8
// closures a trail, all from the same handful of storms, a trail's own record
// is noisy, so each number starts at the shared value and is pulled toward the
// trail's own best fit by n / (n + S) — n its closures, S a strength chosen by
// the practice test, not by hand.
//
// The practice test is leave-one-STORM-out: hide a storm, fit everything on the
// others, predict the hidden one. Storms, not trails or episodes, are the
// independent unit here (every trail sees the same storm), and this is exactly
// the position the live site is in when a new storm arrives. The per-trail model
// ships only where it beats the shared one on that test.
// ======================================================================

const M_GRID = Array.from({ length: 41 }, (_, i) => Math.pow(10, (i - 20) / 20)); // 0.1 … 10, index 20 = 1
const D_GRID = [0, 6, 12, 18, 24, 36, 48, 72];        // steward delay, hours
const S_GRID = [0.5, 1, 2, 4, 8];                     // pull strength, pseudo-closures
const LINE_GRID = [0.1, 0.15, 0.206, 0.25, 0.3, 0.4, 0.5, 0.75, 1];
const MIN_CLOSURES_FOR_LINE = 3;  // a trail needs this many rain closures for a line of its own
const MATCH_H = 24;               // a warning "came true" if the trail closed within this of it
const NEVER_MIN_STORMS = 3;       // storms over the line with zero closures → "never closes"
// What a storm is — stormStarts() / stormOf() — lives in ./storms.js, shared
// with scripts/grade-predictions.js.

const shrinkTo = (own, shared, n, S) => shared + (n / (n + S)) * (own - shared);
const mIndex = (m) => Math.max(0, Math.min(40, Math.round(20 + 20 * Math.log10(m))));

// For every episode, when its bucket drains under each multiplier in M_GRID, at
// the given group rates. The delay never changes the bucket, so one simulation
// per multiplier serves every delay. null entry = declined (rain does not
// explain the closure); a null drain = never drained (charged MISS_H).
function drainTable(eps, rowsFor, params) {
  return eps.map((e) => {
    const trail = meta[e.trail_key];
    const rows = rowsFor(e);
    if (!isWetted(e, rows, params, trail)) return null;
    return M_GRID.map((m) => drainTime(simulate(rows, trail, { ...params, trailMult: { [e.trail_key]: m } }), e.closed_ts, params));
  });
}

const reopenError = (e, drain, delayH, window) =>
  drain === null ? MISS_H : (snapToWindow(drain + delayH * HOUR, window) - e.opened_ts) / HOUR;

// Per-trail multiplier and delay from the training episodes `idx`, pulled toward
// 1 and the shared delay by strength S. withDelay=false holds every delay at 0
// (the model as it was before 2026-12-09).
function fitTrailDrying(eps, drains, idx, window, S, withDelay) {
  const errAt = (list, mi, d) => mae(list.map((i) => reopenError(eps[i], drains[i][mi], d, window)));
  const scoredIdx = idx.filter((i) => drains[i] !== null);
  let delay = 0;
  if (withDelay) {
    let best = Infinity;
    for (const d of D_GRID) { const err = errAt(scoredIdx, 20, d); if (err < best) { best = err; delay = d; } }
  }
  const byTrail = {};
  for (const i of scoredIdx) (byTrail[eps[i].trail_key] ||= []).push(i);
  const mult = {}, trailDelay = {};
  for (const [key, mine] of Object.entries(byTrail)) {
    let best = { mi: 20, d: delay, err: Infinity };
    for (let mi = 0; mi < M_GRID.length; mi++) {
      for (const d of withDelay ? D_GRID : [0]) {
        const err = errAt(mine, mi, d);
        if (err < best.err) best = { mi, d, err };
      }
    }
    const n = mine.length;
    mult[key] = M_GRID[mIndex(Math.exp(shrinkTo(Math.log(M_GRID[best.mi]), 0, n, S)))];
    if (withDelay) trailDelay[key] = +shrinkTo(best.d, delay, n, S).toFixed(1);
  }
  return { delay, mult, trailDelay };
}

function predictWith(model, e, drains, i, window) {
  if (drains[i] === null) return null;
  const mi = mIndex(model.mult[e.trail_key] ?? 1);
  const d = model.trailDelay?.[e.trail_key] ?? model.delay ?? 0;
  return reopenError(e, drains[i][mi], d, window);
}

// The drying half of the practice test. Returns every candidate's hidden-storm
// errors, so the caller can compare them and pick.
function practiceDrying(eps, rowsFor, base, starts) {
  const foldOf = eps.map((e) => stormOf(starts, e.closed_ts));
  const folds = [...new Set(foldOf)];
  const candidates = [{ name: "soil type only", S: Infinity, withDelay: false }]
    .concat(S_GRID.flatMap((S) => [false, true].map((withDelay) =>
      ({ name: `per trail, pull ${S}${withDelay ? ", + delay" : ""}${S === SHRINK && !withDelay ? " (live today)" : ""}`, S, withDelay }))));
  for (const c of candidates) c.errs = [];
  for (const f of folds) {
    const train = eps.map((_, i) => i).filter((i) => foldOf[i] !== f);
    const test = eps.map((_, i) => i).filter((i) => foldOf[i] === f);
    const { kAll, k } = fitRates(train.map((i) => eps[i]), rowsFor, base);
    const params = { ...base, kAll, k, trailMult: {} };
    const drains = drainTable(eps, rowsFor, params);
    for (const c of candidates) {
      const model = c.S === Infinity ? { mult: {}, delay: 0 } : fitTrailDrying(eps, drains, train, base.reopenWindow, c.S, c.withDelay);
      for (const i of test) {
        const err = predictWith(model, eps[i], drains, i, base.reopenWindow);
        if (err !== null) c.errs.push(err);
      }
    }
  }
  return { candidates, folds: folds.length };
}

// Each trail's status over time, for "was it open when the warning would have
// fired?" and "did it close?".
function statusTimeline(events) {
  const byTrail = {};
  for (const e of events) (byTrail[e.trail_key] ||= []).push({ t: eventTime(e), closed: isClosedStatus(e.status), first: e.prev_status === null });
  for (const list of Object.values(byTrail)) list.sort((a, b) => a.t - b.t);
  return byTrail;
}

function rideableAt(list, t) {
  let state = null;
  for (const x of list) { if (x.t > t) break; state = !x.closed; }
  return state === true;
}

// Warnings and closures for one trail at one close line, each tagged with its
// storm. A warning is an upward crossing while the trail is open (outside any
// standing schedule), at most one per MATCH_H; a rain closure is an open→closed
// change the classifier calls "weather".
function warningRecord(trail, series, list, rows, line, starts) {
  const since = list[0]?.t ?? Infinity;
  const closures = list.filter((x, i) => i > 0 && x.closed && !list[i - 1].closed && !x.first)
    .filter((x) => classifyClosure(trail, x.t, rows, x.t + (RAIN_AFTER_CLOSE_H + 1) * HOUR).category === "weather")
    .map((x) => x.t);
  const warnings = [];
  for (let i = 1; i < series.length; i++) {
    const p = series[i];
    if (p.hour_ts < since || !(series[i - 1].w < line && p.w >= line)) continue;
    if (warnings.length && p.hour_ts - warnings[warnings.length - 1] < MATCH_H * HOUR) continue;
    if (!rideableAt(list, p.hour_ts) || inScheduledClosure(trail, p.hour_ts)) continue;
    warnings.push(p.hour_ts);
  }
  const near = (a, list2) => list2.some((b) => Math.abs(a - b) <= MATCH_H * HOUR);
  return {
    closures: closures.map((t) => ({ t, storm: stormOf(starts, t), caught: near(t, warnings) })),
    warnings: warnings.map((t) => ({ t, storm: stormOf(starts, t), hit: near(t, closures) }))
  };
}

// Trails whose bucket went over the line in NEVER_MIN_STORMS or more storms
// WHILE OPEN, and were never once closed on Trailforks — for any reason. The
// "while open" matters: a trail shut since before the archive began has no
// open→closed change either, and is the opposite of never closing.
function findNeverCloses(seriesOf, timelines, close, starts) {
  const out = [];
  for (const t of TRAILS) {
    if (t.allWeather) continue;
    const list = timelines[t.key] || [];
    if (!list.length || list.some((x, i) => i > 0 && x.closed && !list[i - 1].closed)) continue;
    const s = seriesOf(t);
    const storms = new Set();
    for (let i = 1; i < s.length; i++) {
      if (s[i].hour_ts >= list[0].t && s[i - 1].w < close && s[i].w >= close && rideableAt(list, s[i].hour_ts)) {
        storms.add(stormOf(starts, s[i].hour_ts));
      }
    }
    if (storms.size >= NEVER_MIN_STORMS) out.push({ key: t.key, storms: storms.size });
  }
  return out;
}

// The closing half of the practice test: per-trail lines picked on the other
// storms, scored on the hidden one, against the shared line everywhere.
function practiceClosing(trails, records, close, starts) {
  const score = (r) => r.warnings.filter((w) => w.hit).length - r.warnings.filter((w) => !w.hit).length;
  const pick = (key, keep) => {
    const own = records[key][close].closures.filter((c) => keep(c.storm)).length;
    if (own < MIN_CLOSURES_FOR_LINE) return close;
    let best = close, bestScore = -Infinity;
    for (const line of LINE_GRID) {
      const r = records[key][line];
      const s = score({ warnings: r.warnings.filter((w) => keep(w.storm)) });
      if (s > bestScore || (s === bestScore && Math.abs(line - close) < Math.abs(best - close))) { best = line; bestScore = s; }
    }
    return best;
  };
  const tally = () => ({ caught: 0, missed: 0, falseAlarms: 0 });
  const shared = tally(), custom = tally();
  const add = (t, r, storm) => {
    for (const c of r.closures) if (c.storm === storm) c.caught ? t.caught++ : t.missed++;
    for (const w of r.warnings) if (w.storm === storm && !w.hit) t.falseAlarms++;
  };
  for (let storm = -1; storm < starts.length; storm++) {
    for (const t of trails) {
      add(shared, records[t.key][close], storm);
      add(custom, records[t.key][pick(t.key, (s) => s !== storm)], storm);
    }
  }
  const lines = Object.fromEntries(trails.map((t) => [t.key, pick(t.key, () => true)]).filter(([, l]) => l !== close));
  return { shared, custom, lines };
}

(async () => {
  const fromIdx = process.argv.indexOf("--from");
  const archive = fromIdx > 0
    ? JSON.parse(readFileSync(process.argv[fromIdx + 1], "utf8"))
    : loadArchive(process.argv.includes("--remote"));
  const episodes = deriveEpisodes(archive.events, archive.byTrailWeather);
  const eps = episodes.filter((e) => e.usable && e.start_known);
  console.log(`${eps.length} usable drying episodes on ${new Set(eps.map((e) => e.trail_key)).size} trails\n`);

  const rowCache = new Map();
  const rowsFor = (e) => {
    const id = `${e.trail_key}|${e.closed_ts}`;
    if (!rowCache.has(id)) {
      rowCache.set(id, windowRows(archive.byTrailWeather[e.trail_key] || [], e.closed_ts - SPIN_UP, e.closed_ts + HORIZON));
    }
    return rowCache.get(id);
  };

  // --window <from>-<to> overrides the learned window, local hours, `to`
  // exclusive (e.g. 5-23 = 5:00 AM up to 11:00 PM). The window only decides where
  // a prediction is PLACED, not which reopen times count, so compare both with
  // the practice test below before shipping an override.
  const reopenWindowFitted = learnWindow(eps);
  const winIdx = process.argv.indexOf("--window");
  let reopenWindow = reopenWindowFitted;
  if (winIdx > 0) {
    const m = /^(\d{1,2})-(\d{1,2})$/.exec(process.argv[winIdx + 1] || "");
    const from = m && +m[1], to = m && +m[2];
    if (!m || from < 0 || to > 24 || from >= to) throw new Error(`--window needs <from>-<to> local hours, e.g. 5-23; got ${process.argv[winIdx + 1]}`);
    reopenWindow = { from, to };
  }
  console.log(`steward reopen window (local): ${reopenWindow.from}:00 – ${reopenWindow.to}:00` +
    (reopenWindow === reopenWindowFitted ? "" : `  (OVERRIDDEN by --window; learned ${reopenWindowFitted.from}:00 – ${reopenWindowFitted.to}:00)`) + "\n");

  const fits = [fitVariant(eps, rowsFor, "et0", null, reopenWindow)];
  for (const tBase of [40, 50, 60]) fits.push(fitVariant(eps, rowsFor, "temp", tBase, reopenWindow));

  const isOct1 = (e) => e.closed_at >= "2026-09-30T12" && e.closed_at < "2026-10-03";
  console.log("Reopen-time error in hours (positive = predicted too late)\n");
  console.table(fits.map((f) => ({
    variant: f.params.variant + (f.params.tBase ? ` >${f.params.tBase}°F` : ""),
    cap: f.params.cap,
    open: f.params.open,
    "LOTO mae": summary(f.loto).mae,
    "LOTO median": summary(f.loto).median_abs,
    "LOTO p80": summary(f.loto).p80_abs,
    "LOTO bias": summary(f.loto).bias,
    "in-sample mae": summary(f.inSample).mae,
    "other storms mae": summary(f.loto.filter((r) => !isOct1(r.e))).mae,
    "other n": summary(f.loto.filter((r) => !isOct1(r.e))).n,
    declined: summary(f.loto).declined
  })));

  const winner = fits.reduce((a, b) => (summary(b.loto).mae < summary(a.loto).mae ? b : a));
  const loser = fits.filter((f) => f.params.variant !== winner.params.variant)
    .reduce((a, b) => (summary(b.loto).mae < summary(a.loto).mae ? b : a));
  console.log(`\nWinner: ${winner.params.variant}${winner.params.tBase ? ` >${winner.params.tBase}°F` : ""} — ` +
    `leave-one-trail-out error ${summary(winner.loto).mae} h vs ${summary(loser.loto).mae} h for the best ${loser.params.variant} fit.`);
  console.log(`rates by soil group: ${GROUPS.map((g) => `${g}=${winner.params.k[g]}`).join("  ")}  (pooled ${winner.params.kAll})`);

  console.log("\nPer episode, winner (LOTO = predicted with parameters fitted without that trail):");
  console.table(winner.loto.map(({ e, err }) => ({
    trail: e.trail_key,
    hyd: e.hyd_group,
    closed: e.closed_at.slice(0, 16),
    "actual h": e.hours_closed,
    "LOTO err h": err === null ? "declined" : +err.toFixed(1),
    mult: winner.params.trailMult[e.trail_key]
  })).sort((a, b) => a.closed.localeCompare(b.closed)));

  const levels = closeLevels(eps, rowsFor, winner.params);
  const ws = levels.map((l) => l.w);
  console.log("\nbucket at closure, sorted:", levels.sort((a, b) => a.w - b.w)
    .map((l) => `${l.e.trail_key}@${l.e.closed_at.slice(5, 10)}=${l.w.toFixed(2)}`).join("  "));
  // The 20th percentile: a level most real closures had reached. Lower would
  // flag every drizzle; higher would miss the stewards who close early.
  const closeFitted = +Math.max(winner.params.open * 2, pct(ws, 0.2)).toFixed(3);
  console.log(`\nbucket at closure: min ${Math.min(...ws).toFixed(2)}  p20 ${pct(ws, 0.2).toFixed(2)}  ` +
    `median ${median(ws).toFixed(2)}  max ${Math.max(...ws).toFixed(2)} in  →  close threshold ${closeFitted} in`);
  // --close <in> overrides the fitted line: the 20th percentile is one
  // reasonable rule, not the only one, and the owner may trade catches for
  // fewer false alarms (2026-12-09: the fit said 0.132, replay preferred 0.206).
  // Both values are written, so the choice stays visible in the params file.
  const closeIdx = process.argv.indexOf("--close");
  const close = closeIdx > 0 ? +process.argv[closeIdx + 1] : closeFitted;
  if (!(close > 0)) throw new Error(`--close needs a positive number of inches, got ${process.argv[closeIdx + 1]}`);
  if (close !== closeFitted) console.log(`close threshold OVERRIDDEN by --close: using ${close} in (fitted ${closeFitted})`);

  // ---- Per-trail drying: the practice test, then the final fit ----
  const starts = stormStarts(archive.byTrailWeather);
  console.log(`\nPRACTICE TEST — hide one storm, fit on the rest, predict it (${starts.length} storms in the archive)`);
  const dry = practiceDrying(eps, rowsFor, { ...winner.params, trailMult: {} }, starts);
  const scoreOf = (c) => summary(c.errs.map((err) => ({ err })));
  console.log(`\nReopening error on the hidden storm, hours (${dry.folds} storms with closures; positive = too late):`);
  console.table(dry.candidates.map((c) => ({ model: c.name, n: scoreOf(c).n, mae: scoreOf(c).mae, median: scoreOf(c).median_abs, p80: scoreOf(c).p80_abs, bias: scoreOf(c).bias })));
  const live = dry.candidates.find((c) => c.S === SHRINK && !c.withDelay);
  const best = dry.candidates.reduce((a, b) => (scoreOf(b).mae < scoreOf(a).mae ? b : a));
  const adoptDrying = best !== live && scoreOf(best).mae < scoreOf(live).mae;
  let finalParams = { ...winner.params };
  let band = Math.round(summary(winner.loto).p80_abs);
  if (adoptDrying) {
    const all = eps.map((_, i) => i);
    const model = best.S === Infinity ? { mult: {}, delay: 0, trailDelay: {} }
      : fitTrailDrying(eps, drainTable(eps, rowsFor, { ...winner.params, trailMult: {} }), all, reopenWindow, best.S, best.withDelay);
    finalParams = { ...winner.params, trailMult: model.mult, delay: model.delay, trailDelay: model.trailDelay };
    band = Math.round(scoreOf(best).p80_abs);
    console.log(`→ SHIPS: "${best.name}" (${scoreOf(best).mae} h vs ${scoreOf(live).mae} h live today). Shared delay ${model.delay} h.`);
  } else {
    console.log(`→ Kept as today: "${live.name}" was not beaten (${scoreOf(live).mae} h).`);
  }
  console.log(`display band: ±${band} h (80th percentile of the chosen model's error)`);

  // ---- Never-closes trails, then per-trail close lines ----
  finalParams.close = close;
  const timelines = statusTimeline(archive.events);
  const seriesCache = new Map();
  const seriesOf = (t) => {
    if (!seriesCache.has(t.key)) seriesCache.set(t.key, simulate(archive.byTrailWeather[t.key] || [], t, finalParams));
    return seriesCache.get(t.key);
  };
  const never = findNeverCloses(seriesOf, timelines, close, starts);
  console.log(`\nNEVER CLOSES (over the line in ≥${NEVER_MIN_STORMS} storms, never closed on Trailforks): ` +
    (never.map((n) => `${n.key} (${n.storms} storms)`).join(", ") || "none"));
  const neverKeys = new Set(never.map((n) => n.key));
  const lineTrails = TRAILS.filter((t) => !t.allWeather && !neverKeys.has(t.key) && timelines[t.key]?.length);
  const records = {};
  for (const t of lineTrails) {
    records[t.key] = {};
    for (const line of new Set([...LINE_GRID, close])) {
      records[t.key][line] = warningRecord(t, seriesOf(t), timelines[t.key], archive.byTrailWeather[t.key] || [], line, starts);
    }
  }
  const closing = practiceClosing(lineTrails, records, close, starts);
  console.log("\nClose warnings on the hidden storm (never-closes and all-weather trails left out of both):");
  console.table({ [`shared line ${close} in`]: closing.shared, "each trail's own line": closing.custom });
  const s = closing.shared, c = closing.custom;
  const adoptClose = c.caught >= s.caught && c.falseAlarms <= s.falseAlarms && (c.caught > s.caught || c.falseAlarms < s.falseAlarms);
  console.log(adoptClose
    ? `→ SHIPS: per-trail lines for ${Object.keys(closing.lines).length} trail(s): ${Object.entries(closing.lines).map(([k, l]) => `${k}=${l}`).join("  ")}`
    : "→ Kept as today: per-trail lines did not catch at least as many closures for no more false alarms.");

  if (!process.argv.includes("--write")) {
    console.log("\nNothing written. Re-run with --write to emit public/drying-params.js.");
    return;
  }
  // The day the DATA ends, not the day this ran. The weekly review fits a backup
  // copy (--db) that stops at its 09:02 UTC export, and the next grade starts at
  // fittedAt: stamping "today" on a copy from yesterday would leave the hours in
  // between graded by nobody. On the live archive the two are the same day.
  let dataEnd = 0;
  for (const w of archive.weather) if (w.hour_ts > dataEnd) dataEnd = w.hour_ts;
  const out = {
    fittedAt: new Date((dataEnd || Date.now() / 1000) * 1000).toISOString().slice(0, 10),
    episodes: eps.length,
    variant: winner.params.variant,
    tBase: winner.params.tBase,
    cap: winner.params.cap,
    open: winner.params.open,
    close,
    closeFitted,
    kAll: winner.params.kAll,
    k: winner.params.k,
    trailMult: finalParams.trailMult,
    delay: finalParams.delay ?? 0,
    trailDelay: finalParams.trailDelay ?? {},
    trailClose: adoptClose ? closing.lines : {},
    neverCloses: never.map((n) => n.key).sort(),
    reopenWindow,
    reopenWindowFitted,
    bandHours: band,
    // What the practice test said, so the choice is on the record.
    practiceTest: {
      storms: dry.folds,
      reopenMaeLiveToday: scoreOf(live).mae,
      reopenModel: adoptDrying ? best.name : live.name,
      reopenMae: scoreOf(adoptDrying ? best : live).mae,
      closeShared: closing.shared,
      closePerTrail: closing.custom,
      closePerTrailShipped: adoptClose
    }
  };
  writeFileSync(
    new URL("../public/drying-params.js", import.meta.url),
    `// GENERATED by scripts/fit-drying-model.js --write — do not edit by hand.\n` +
    `// Re-run the fit after each storm; see CLAUDE.md "Drying model".\n` +
    `export const DRYING_PARAMS = ${JSON.stringify(out, null, 2)};\n`
  );
  console.log("\nwrote public/drying-params.js");
})();
