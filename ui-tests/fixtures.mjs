// Fixed data and a fixed clock, so every run lays out the same page.
//
// The data is the worst case for popups, not a realistic day: EVERY trail has a
// stale "Updated" date (so every row carries the "No recent update" tooltip,
// including the last row of each section), closed trails carry a reopening
// estimate and some open ones a close warning (taller rows), and every trail
// has a rain strip.
import { TRAILS } from "../public/trails.js";

// A Sunday afternoon, Central time. Stale = more than six weeks before this.
export const NOW = new Date("2026-12-20T20:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
const HOUR = 3600;

const STATUS_CYCLE = ["Open", "Closed", "Closed", "Open", "Wet"];

export function statusData() {
  const statuses = {};
  TRAILS.forEach((t, i) => {
    statuses[t.key] = { status: STATUS_CYCLE[i % STATUS_CYCLE.length], updated: "Aug 11, 2026", detail: "" };
  });
  return { updatedAt: NOW.toISOString(), statuses };
}

export function weatherData() {
  const start = Math.floor(NOW_S / HOUR) * HOUR;
  const times = Array.from({ length: 24 }, (_, i) => start + i * HOUR);
  const weather = {};
  TRAILS.forEach((t, i) => {
    weather[t.key] = {
      pop: times.map((_, h) => (i * 7 + h * 11) % 100),
      precip: times.map((_, h) => ((i + h) % 4) * 0.02),
      temp: times.map(() => 55)
    };
  });
  return { updatedAt: NOW.toISOString(), times, weather };
}

export function predictionData() {
  const predictions = {};
  TRAILS.forEach((t, i) => {
    const status = STATUS_CYCLE[i % STATUS_CYCLE.length];
    if (status === "Closed") predictions[t.key] = { basis: "weather", reopenAt: NOW_S + 30 * HOUR };
    else if (i % 3 === 0) predictions[t.key] = { basis: "forecast", closeAt: NOW_S + 8 * HOUR };
  });
  return { updatedAt: NOW.toISOString(), bandHours: 70, predictions };
}

// Load the page with the fixed clock and data. Map tiles are blocked (they
// only paint inside the map and would make every run fetch from OSM); the
// Google Fonts stay, because the font decides how wide every row is.
//
// `predictions: false` answers /api/predictions with a 503, so no row has an
// estimate line. That is the TIGHT case for a popup hanging below the date:
// the estimate line adds height under it, and with it the old downward
// tooltip ended 2px inside the card and the clipping bug went unseen.
//
// `textScale` enlarges the root font size, as a phone's larger-text setting
// does (the page's popups are sized in rem). The bug that started these tests
// only showed on a phone: at desktop text sizes the old tooltip ended 1px
// inside the card.
export async function loadPage(page, { width, height = 900, predictions = true, textScale = 1 }) {
  await page.setViewportSize({ width, height });
  await page.clock.setFixedTime(NOW);
  await page.route("**/tile.openstreetmap.org/**", (r) => r.abort());
  await page.route("**/api/status", (r) => r.fulfill({ json: statusData() }));
  await page.route("**/api/weather", (r) => r.fulfill({ json: weatherData() }));
  await page.route("**/api/predictions", (r) =>
    predictions ? r.fulfill({ json: predictionData() }) : r.fulfill({ status: 503, body: "" }));
  // Not "load": that waits for Google Fonts, which sometimes hung WebKit for
  // the whole 30 s test timeout. The rows are what matter; the fonts get 5 s.
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.waitForFunction((n) => document.querySelectorAll(".trail-row .rain-bar").length >= n, TRAILS.length);
  // ...but every stylesheet must be IN EFFECT. While any stylesheet in <head>
  // is still loading (Google Fonts' is the slow one), WebKit applies none of
  // them, so the page lays out unstyled — map tiles 3,000px past the window —
  // even though link.sheet is already set on the site's own. document.styleSheets
  // lists a sheet only once it applies, in both browsers.
  await page.waitForFunction(
    () => document.styleSheets.length >= document.querySelectorAll('link[rel="stylesheet"]').length,
    null, { timeout: 15000 });
  if (textScale !== 1) await page.addStyleTag({ content: `html { font-size: ${textScale * 100}% !important; }` });
  // Show the alerts button, as staging does and as launch will, so the header is
  // tested with it ("Trail Alerts" is the widest of the header buttons).
  await page.evaluate(() => { document.getElementById("alerts-btn").hidden = false; });
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 5000))]));
}
