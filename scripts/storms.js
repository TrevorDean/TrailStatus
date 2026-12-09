// What counts as "a storm" — shared by the drying-model fit (its leave-one-storm-
// out practice test) and the prediction grader (false alarms are counted per
// trail per storm), so the two can never disagree about where one storm ends and
// the next begins.
//
// Storms are the independent unit in this project: every trail sees the same
// storm, so 58 trails in one storm is one event, not 58 (CLAUDE.md, item 5).

import { observedRain, RAIN_AFTER_CLOSE_H } from "../closure-classify.js";

const HOUR = 3600;
export const STORM_GAP_H = 48;        // dry hours that separate one storm from the next
export const STORM_RAIN_IN = 0.02;    // regional-mean rain in an hour that counts as "raining"

// Storm start times, from the regional mean of observed rain: a storm begins at
// a raining hour preceded by STORM_GAP_H without one. `byTrail` maps trail key →
// hourly rows that observedRain() can read (weather rows with rain merged on, or
// rain_hourly rows shaped as { hour_ts, rain_obs_in }).
export function stormStarts(byTrail) {
  const sum = new Map(), n = new Map();
  for (const rows of Object.values(byTrail)) {
    for (const r of rows) {
      const x = observedRain(r);
      if (x == null) continue;
      sum.set(r.hour_ts, (sum.get(r.hour_ts) || 0) + x);
      n.set(r.hour_ts, (n.get(r.hour_ts) || 0) + 1);
    }
  }
  const starts = [];
  let lastWet = -Infinity;
  for (const h of [...sum.keys()].sort((a, b) => a - b)) {
    if (sum.get(h) / n.get(h) < STORM_RAIN_IN) continue;
    if (h - lastWet > STORM_GAP_H * HOUR) starts.push(h);
    lastWet = h;
  }
  return starts;
}

// Which storm a moment belongs to: the index of the storm in progress, or -1
// before the first. Shifted by RAIN_AFTER_CLOSE_H because stewards close ahead
// of the rain: a closure the evening before a storm is that storm's closure.
// Everything after a storm, until the next one starts, belongs to it — so
// hiding a storm hides its whole aftermath too.
export function stormOf(starts, ts) {
  let f = -1;
  for (let i = 0; i < starts.length && starts[i] <= ts + RAIN_AFTER_CLOSE_H * HOUR; i++) f = i;
  return f;
}
