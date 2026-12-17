// The grading rules for the live predictions, as one pure function, so the
// weekly report (grade-predictions.js) and the accuracy scoreboard
// (accuracy-scoreboard.js) grade with exactly the same definitions. The rules
// themselves are written out in the header of grade-predictions.js; change
// them here and update that header.
//
// No D1, no network: callers read the archive and pass the rows in.

import { stormStarts, stormOf } from "./storms.js";
import { isClosedStatus } from "../public/status-buckets.js";
import { eventTime, classifyClosure, RAIN_AFTER_CLOSE_H } from "../closure-classify.js";

export const HOUR = 3600, DAY = 86400;
export const LEAD_BUCKETS = [["0-12 h", 0, 12], ["12-24 h", 12, 24], ["24-48 h", 24, 48], ["48 h+", 48, Infinity]];
export const MATCH_H = 24;          // a close warning came true if the trail closed within this of the time it gave
export const WARN_WINDOW_H = 72;    // ...and it was shown in this long before the closure

export const median = (xs) => { if (!xs.length) return NaN; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const r1 = (x) => (x == null || Number.isNaN(x) ? null : Math.round(x * 10) / 10);
export const fmt = (t) => new Date(t * 1000).toLocaleString("en-US", { timeZone: "America/Chicago", weekday: "short", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });

// A closure was warned in time when its result reads "warned N h ahead".
export const warnedInTime = (c) => c.result.startsWith("warned ") && !c.result.includes("but");

/**
 * Grade everything that happened in [since, until).
 *  logRows  prediction_log rows (trail_key, made_at, basis, status, reopen_at, reopen_after, close_at, overdue)
 *  events   status_events rows (trail_key, prev_status, status, reported_ts, observed_at), oldest first per trail
 *  rainRows rain_hourly rows (trail_key, hour_ts, rain_in)
 *  meta     trail key → trails.js entry
 * Rows from before `since` are used for context (closures that began earlier),
 * never graded themselves.
 */
export function gradeWindow({ logRows, events, rainRows, since, until, meta }) {
  const rainBy = {};
  for (const r of rainRows) (rainBy[r.trail_key] ||= []).push({ hour_ts: r.hour_ts, rain_obs_in: r.rain_in });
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
  // One entry per graded reopening: its storm (by when the closure began) and
  // the median error of its rows in each lead bucket it has rows in.
  const reopenings = [];
  const perClosure = [];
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
      const bucketErr = {};
      for (const [b, lo, hi] of LEAD_BUCKETS) {
        const errs = est.filter((r) => { const lead = (ev.t - r.made_at) / HOUR; return lead >= lo && lead < hi; })
          .map((r) => (r.reopen_at - ev.t) / HOUR);
        if (errs.length) bucketErr[b] = median(errs);
      }
      reopenings.push({ trail: key, closedT: closedEv.t, reopenT: ev.t, storm: stormOf(starts, closedEv.t), bucketErr,
        dueAheadH: dry ? (ev.t - dry.made_at) / HOUR : null });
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
  const byBucket = Object.fromEntries(LEAD_BUCKETS.map(([b]) => [b, reopenings.filter((r) => b in r.bucketErr).map((r) => r.bucketErr[b])]));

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
        aheadH: hit ? (ev.t - hit.made_at) / HOUR : null,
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

  // A storm that began before the window is listed only if something in the
  // window belongs to it (its aftermath runs until the next storm starts).
  const stormsShown = stormsHere.filter((i) => starts[i] >= since
    || closures.some((c) => c.storm === i) || falseAlarms.some((f) => f.storm === i));

  return { rainBy, starts, stormEnd, stormsShown, reopenings, perClosure, byBucket, scheduled, closures, warnedTrailStorms, falseAlarms };
}
