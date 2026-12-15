// Verifies the drying-model estimates in the page: the second line in the
// Updated cell ("Estimated to reopen ~Thu afternoon", "May close today evening") and the popup's
// Estimate row. An estimate shows only while the live status agrees with it,
// adds no grid cell, and a failed /api/predictions renders nothing at all.
//
// Boots the real public/script.js under jsdom, like verify-weather.mjs.
// Exits NON-ZERO on failure.
import { JSDOM } from "jsdom";
import { readFileSync, writeFileSync } from "node:fs";
import { TRAILS } from "../public/trails.js";

const html = readFileSync("public/index.html", "utf8");
const src = readFileSync("public/script.js", "utf8")
  .replace('from "/status-buckets.js"', 'from "../public/status-buckets.js"')
  .replace('from "/trails.js"', 'from "../public/trails.js"')
  .replace('from "/trail-stats.js"', 'from "../public/trail-stats.js"');

const [CLOSED, OPEN, REOPENED, OVERDUE, PLAIN, SCHEDULED, MUDDY, DRIED, STALE] = TRAILS.slice(0, 9).map((t) => t.key);
const now = Date.now() / 1000;
const STATUSES = {
  [CLOSED]: { status: "Closed", updated: "1 day" },
  [OPEN]: { status: "Open", updated: "1 day" },
  [REOPENED]: { status: "Open", updated: "1 min" },   // reopened since the estimate
  [OVERDUE]: { status: "Closed", updated: "3 days" },
  [PLAIN]: { status: "Open", updated: "1 day" },
  [SCHEDULED]: { status: "Closed", updated: "2 hours" },
  [MUDDY]: { status: "Open", updated: "5 days" },
  [DRIED]: { status: "Open", updated: "5 days" },
  // An old date on a trail WITH an updatedNote, and on one without.
  "oak-cliff-nature-preserve": { status: "Open", updated: "Oct 21, 2025" },
  [STALE]: { status: "Closed", updated: "Oct 21, 2025" }
};
const PREDICTIONS = {
  updatedAt: new Date().toISOString(),
  bandHours: 47,
  predictions: {
    [CLOSED]: { basis: "weather", reopenAt: now + 3 * 86400 },
    [OPEN]: { basis: "forecast", closeAt: now + 6 * 3600 },
    [REOPENED]: { basis: "weather", reopenAt: now + 86400 },
    [OVERDUE]: { basis: "weather", reopenAt: now + 3600, overdue: true },
    [PLAIN]: { basis: "open" },
    // Tuesday 2026-10-13 1am CDT — a standing schedule's end, shown to the hour.
    [SCHEDULED]: { basis: "scheduled", reopenAt: Date.parse("2026-10-13T06:00:00Z") / 1000 },
    // A trail whose steward never posts closures, after heavy rain.
    [MUDDY]: { basis: "muddy", muddyUntil: now + 2 * 86400 },
    // ...and one whose predicted dry time passed before the next hourly run.
    [DRIED]: { basis: "muddy", muddyUntil: now - 3600 }
  }
};

let bootCount = 0;
async function boot(predictionsResponder) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://localhost:8788/" });
  const { window } = dom;
  const popups = [];
  window.L = {
    map: () => { const m = { setView: () => m, addLayer: () => m, fitBounds: () => m, invalidateSize: () => m, on: () => m }; return m; },
    tileLayer: () => { const t = { addTo: () => t }; return t; },
    layerGroup: () => { const g = { addTo: () => g, clearLayers: () => {}, addLayer: () => g }; return g; },
    divIcon: () => ({}),
    marker: () => { const m = { bindTooltip: () => m, bindPopup: (h) => { popups.push(h); return m; } }; return m; }
  };
  window.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/api/predictions")) return predictionsResponder();
    if (u.includes("/api/weather")) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, json: async () => ({ updatedAt: new Date().toISOString(), statuses: STATUSES }) };
  };
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage,
    fetch: window.fetch, L: window.L, location: window.location,
    requestAnimationFrame: (fn) => setTimeout(fn, 0)
  });
  writeFileSync(`verify/script-predictions-${++bootCount}.mjs`, src);
  await import(`./script-predictions-${bootCount}.mjs`);
  await new Promise((r) => setTimeout(r, 400));
  const d = window.document;
  await new Promise((r) => setTimeout(r, 200));
  return { window, d, popups };
}

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const rowFor = (d, key) => d.querySelector(`.trail-row[data-key="${key}"]`);
const cellsOf = (row) => [...row.children].filter((c) => !c.classList.contains("trail-stats-tip"));
const line = (d, key) => rowFor(d, key).querySelector(".prediction");

console.log("=== estimates present ===");
{
  const { window: w, d, popups } = await boot(() => ({ ok: true, json: async () => PREDICTIONS }));
  check("closed trail: a reopening estimate, labelled as one", /^Estimated to reopen ~/.test(line(d, CLOSED)?.textContent || ""), true);
  check("...styled as a reopening", line(d, CLOSED)?.classList.contains("prediction-reopen"), true);
  // The ±hours band is not shown to riders (2026-12-14, the owner's call).
  check("...with no ± hours band in its title", /±/.test(line(d, CLOSED)?.getAttribute("title") || ""), false);
  check("open trail, rain coming: a closing warning", /^May close /.test(line(d, OPEN)?.textContent || ""), true);
  check("...styled as a warning", line(d, OPEN)?.classList.contains("prediction-close"), true);
  // Whole words, never "PM" beside "eve" (2026-12-13).
  check("list estimates name the part of the day in full",
    [CLOSED, OPEN].every((k) => / (morning|afternoon|evening)$/.test(line(d, k)?.textContent || "")), true);
  check("trail reopened since the estimate: nothing shown", line(d, REOPENED), null);
  check("drained but still shut: 'Due to reopen'", line(d, OVERDUE)?.textContent, "Due to reopen");
  check("...explained for the rider in its title", line(d, OVERDUE)?.getAttribute("title"),
    "This trail is usually reopened by now. It may open soon, or the steward may be waiting for it to dry more.");
  check("nothing to say: nothing shown", line(d, PLAIN), null);
  check("scheduled closure: the exact reopening hour, no '~'", /^Reopens \S+ 1 AM$/.test(line(d, SCHEDULED)?.textContent || ""), true);
  check("...and says it is the regular schedule", /regular schedule/.test(line(d, SCHEDULED)?.getAttribute("title") || ""), true);
  check("never-closes trail after rain: 'Likely muddy until ~…'", /^Likely muddy until ~/.test(line(d, MUDDY)?.textContent || ""), true);
  check("...in the caution amber, not the closure red", line(d, MUDDY)?.classList.contains("prediction-muddy"), true);
  check("...and its title says to use judgement", /best judgement/.test(line(d, MUDDY)?.getAttribute("title") || ""), true);
  check("...and adds no grid cell", cellsOf(rowFor(d, MUDDY)).length, cellsOf(rowFor(d, PLAIN)).length);
  check("past its dry time: the note is gone", line(d, DRIED), null);
  check("the estimate lives inside the Updated cell", line(d, CLOSED)?.parentElement.classList.contains("status-updated"), true);
  check("and adds no grid cell", cellsOf(rowFor(d, CLOSED)).length, cellsOf(rowFor(d, PLAIN)).length);
  check("heading still matches the row", d.querySelector(".trail-heading").children.length, cellsOf(rowFor(d, CLOSED)).length);

  await new Promise((r) => setTimeout(r, 300));
  const latest = popups.slice(-TRAILS.length);
  const popupFor = (key) => latest.find((p) => p.includes(`href="${TRAILS.find((t) => t.key === key).url}"`));
  check("closed trail's popup spells out the estimate", /Estimate:<\/strong> Reopening around /.test(popupFor(CLOSED) || ""), true);
  // Said once, by the label: it read "Estimate: Estimated reopening... Estimated from..." (2026-12-13).
  check("...without repeating 'Estimate' in its text", (popupFor(CLOSED) || "").match(/Estimat/g)?.length, 1);
  check("open trail's popup carries the warning", /Forecast rain may close/.test(popupFor(OPEN) || ""), true);
  check("a trail with nothing to say has no Estimate row", /Estimate:/.test(popupFor(PLAIN) || ""), false);
  check("the muddy trail's popup carries the note", /stays Open even when wet/.test(popupFor(MUDDY) || ""), true);
}

console.log("\n=== the live count under the title ===");
{
  const { d } = await boot(() => ({ ok: true, json: async () => PREDICTIONS }));
  // Open bucket only: OPEN, REOPENED, PLAIN, MUDDY, DRIED and Oak Cliff.
  check("counts open trails over the whole network",
    d.getElementById("open-count").textContent, `6 of ${TRAILS.length} trails open`);
  check("and looks live", d.querySelector(".title-live").classList.contains("title-live-down"), false);
}

console.log("\n=== one tooltip per date ===");
{
  // Oak Cliff's old date sat inside BOTH its updatedNote tooltip and the
  // "No recent update" one, and the two drew over each other (2026-12-15).
  const { d } = await boot(() => ({ ok: true, json: async () => PREDICTIONS }));
  const cell = (key) => rowFor(d, key).querySelector(".status-updated");
  const oak = cell("oak-cliff-nature-preserve");
  check("a trail with its own note shows only that tooltip",
    [oak.querySelectorAll("[data-tooltip]").length, !!oak.querySelector(".updated-note")], [1, true]);
  check("a plain old date still gets the 'No recent update' tooltip",
    !!cell(STALE).querySelector(".stale-date"), true);
}

console.log("\n=== /api/predictions down ===");
{
  const { d } = await boot(() => ({ ok: false, status: 503, json: async () => ({}) }));
  check("no estimate lines anywhere", d.querySelectorAll(".prediction").length, 0);
  check("rows still render", !!rowFor(d, CLOSED), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
