// The page layout since 2026-12-15: no view switcher; the map on top and the
// list under it, both drawn on load; then the Trail Organization and Community
// link sections, collapsed until their heading is clicked.
// (Replaces the old default-view check, which pinned the List/Map toggle.)
// Exits NON-ZERO on failure.
import { JSDOM } from "jsdom";
import { readFileSync, writeFileSync } from "node:fs";

const html = readFileSync("public/index.html", "utf8");

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

console.log("=== markup before JS ===");
const pre = new JSDOM(html).window.document;
check("no view switcher", pre.querySelectorAll("[data-view]").length, 0);
const mapEl = pre.querySelector("#trail-map");
const listEl = pre.querySelector("#trail-groups");
check("map comes before the list",
  !!(mapEl.compareDocumentPosition(listEl) & mapEl.ownerDocument.defaultView.Node.DOCUMENT_POSITION_FOLLOWING), true);
check("neither is hidden", [mapEl.classList.contains("hidden"), listEl.classList.contains("hidden")], [false, false]);
const links = [...pre.querySelectorAll(".manual-checks")];
check("two link sections, both after the list",
  links.map((s) => !!(listEl.compareDocumentPosition(s) & 4)), [true, true]);
check("both link sections start collapsed", links.map((s) => s.classList.contains("collapsed")), [true, true]);

const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://localhost:8788/" });
const { window } = dom;
const captured = { markers: 0 };
window.L = {
  map: () => { const m = { setView: () => m, addLayer: () => m, fitBounds: () => m, invalidateSize: () => m, on: () => m }; return m; },
  tileLayer: () => { const t = { addTo: () => t }; return t; },
  layerGroup: () => { const g = { addTo: () => g, clearLayers: () => { captured.markers = 0; }, addLayer: () => { captured.markers++; return g; } }; return g; },
  divIcon: () => ({}),
  marker: () => { const m = { bindTooltip: () => m, bindPopup: () => m }; return m; }
};
window.fetch = async () => ({ ok: true, json: async () => ({ updatedAt: new Date().toISOString(), statuses: {} }) });
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage,
  fetch: window.fetch, L: window.L, location: window.location,
  requestAnimationFrame: (fn) => setTimeout(fn, 0)
});

const script = readFileSync("public/script.js", "utf8")
  .replace('from "/status-buckets.js"', 'from "../public/status-buckets.js"')
  .replace('from "/trails.js"', 'from "../public/trails.js"')
  .replace('from "/trail-stats.js"', 'from "../public/trail-stats.js"');
writeFileSync("verify/script-dv-test.mjs", script);
await import("./script-dv-test.mjs");
await new Promise((r) => setTimeout(r, 500));

const d = window.document;
console.log("\n=== after load ===");
check("list rows drawn", d.querySelectorAll(".trail-row").length > 0, true);
check("map markers drawn", captured.markers > 0, true);
// This harness serves an empty status feed: the live line must not claim
// "0 of 58 trails open".
check("an empty feed says so under the title", d.getElementById("open-count").textContent, "Status feed unavailable");
check("...with the dot greyed", d.querySelector(".title-live").classList.contains("title-live-down"), true);

console.log("\n=== a filter thins both ===");
const rowsBefore = d.querySelectorAll(".trail-row").length;
const markersBefore = captured.markers;
d.querySelector('[data-difficulty="expert"]').dispatchEvent(new window.Event("click", { bubbles: true }));
check("fewer list rows", d.querySelectorAll(".trail-row").length < rowsBefore, true);
check("fewer map markers", captured.markers < markersBefore, true);

console.log("\n=== the expander opens a link section ===");
const orgs = d.querySelector(".manual-checks");
orgs.querySelector("h2").dispatchEvent(new window.Event("click", { bubbles: true }));
check("clicking the heading expands it", orgs.classList.contains("collapsed"), false);
orgs.querySelector("h2").dispatchEvent(new window.Event("click", { bubbles: true }));
check("clicking again collapses it", orgs.classList.contains("collapsed"), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
