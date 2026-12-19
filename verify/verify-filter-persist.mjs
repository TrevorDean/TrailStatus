import { JSDOM } from "jsdom";
import { readFileSync, writeFileSync } from "node:fs";

const html = readFileSync("public/index.html", "utf8");
const src = readFileSync("public/script.js", "utf8")
  .replace('from "/status-buckets.js"', 'from "../public/status-buckets.js"')
  .replace('from "/trails.js"', 'from "../public/trails.js"')
  .replace('from "/trail-stats.js"', 'from "../public/trail-stats.js"');

// A localStorage that survives between the two page loads, the way a real
// browser's does. jsdom gives each JSDOM instance its own, so share one.
const store = new Map();
const sharedStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear()
};

let bootCount = 0;
// switchToList: the row-counting assertions need the list rendered, but that
// click now persists view:"list" — so view assertions must boot without it.
async function boot(switchToList = true) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://localhost:8788/" });
  const { window } = dom;
  window.L = {
    map: () => { const m = { setView: () => m, addLayer: () => m, fitBounds: () => m, invalidateSize: () => m, on: () => m }; return m; },
    tileLayer: () => { const t = { addTo: () => t }; return t; },
    layerGroup: () => { const g = { addTo: () => g, clearLayers: () => {}, addLayer: () => g }; return g; },
    divIcon: () => ({}),
    marker: () => { const m = { bindTooltip: () => m, bindPopup: () => m }; return m; }
  };
  window.fetch = async () => ({ ok: true, json: async () => ({ updatedAt: new Date().toISOString(), statuses: {} }) });
  Object.assign(globalThis, {
    window, document: window.document, localStorage: sharedStorage,
    fetch: window.fetch, L: window.L, location: window.location,
    requestAnimationFrame: (fn) => setTimeout(fn, 0)
  });
  // Fresh module URL each boot so the module body re-executes.
  const path = `verify/script-persist-${++bootCount}.mjs`;
  writeFileSync(path, src);
  await import(`./script-persist-${bootCount}.mjs`);
  await new Promise((r) => setTimeout(r, 400));
  // The list is always on the page now (no view switcher since 2026-12-15).
  return { window, d: window.document };
}

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const activeOf = (d, attr) => [...d.querySelectorAll(`[data-${attr}].active`)].map((b) => b.dataset[attr === "status-filter" ? "statusFilter" : attr]);

const click = (el, win) => el.dispatchEvent(new win.Event("click", { bubbles: true }));

console.log("=== load 1: defaults, then set filters ===");
// boot(false): a pure page load with no interaction must not write storage.
let { window: w1, d: d1 } = await boot(false);
check("a visit with no interaction writes nothing", sharedStorage.getItem("ntxmtb-filters"), null);
check("region defaults to All", activeOf(d1, "filter"), ["all"]);
check("difficulty defaults to All", activeOf(d1, "difficulty"), ["all"]);
const rowsAll = d1.querySelectorAll(".trail-row").length;
click(d1.querySelector('[data-difficulty="expert"]'), w1);
click(d1.querySelector('[data-filter="Fort Worth"]'), w1);
click(d1.querySelector('[data-status-filter="rideable"]'), w1);
// Filtered by the buttons only; the search below must not carry over.
const rowsFiltered = d1.querySelectorAll(".trail-row").length;
d1.querySelector("#trail-search").value = "park";
d1.querySelector("#trail-search").dispatchEvent(new w1.Event("input", { bubbles: true }));

const saved = JSON.parse(sharedStorage.getItem("ntxmtb-filters"));
console.log("\n  saved payload:", JSON.stringify(saved));
check("regions persisted", saved.regions, ["Fort Worth"]);
check("difficulty persisted", saved.difficulty, "expert");
check("status persisted", saved.status, "rideable");
check("search NOT persisted (owner's call, 2026-12-18)", "search" in saved, false);

console.log("\n=== load 2: simulate reload ===");
const { d: d2 } = await boot();
check("region restored as active", activeOf(d2, "filter"), ["Fort Worth"]);
check("difficulty restored as active", activeOf(d2, "difficulty"), ["expert"]);
check("status restored as active", activeOf(d2, "status-filter"), ["rideable"]);
check("search box starts empty", d2.querySelector("#trail-search").value, "");
check("clear button hidden", d2.querySelector("#search-clear").classList.contains("hidden"), true);
check("row count matches the button-filtered list, not the full one", d2.querySelectorAll(".trail-row").length, rowsFiltered);
check("and is not the unfiltered count", d2.querySelectorAll(".trail-row").length !== rowsAll, true);

console.log("\n=== no view is saved any more ===");
check("saved payload carries no view", "view" in JSON.parse(sharedStorage.getItem("ntxmtb-filters")), false);

console.log("\n=== stale / corrupt values are ignored ===");
// A returning visitor may still have a `view` saved from before 2026-12-15.
store.set("ntxmtb-filters", JSON.stringify({ regions: ["Atlantis"], status: "bogus", difficulty: "legendary", search: 42, view: "list" }));
const { d: d3 } = await boot();
check("an old saved view leaves both map and list showing",
  [d3.querySelector("#trail-map").classList.contains("hidden"), d3.querySelector("#trail-groups").classList.contains("hidden")], [false, false]);
check("unknown region dropped", activeOf(d3, "filter"), ["all"]);
check("unknown status falls back to all", activeOf(d3, "status-filter"), ["all"]);
check("unknown difficulty falls back to all", activeOf(d3, "difficulty"), ["all"]);
check("non-string search ignored", d3.querySelector("#trail-search").value, "");
check("full list shown", d3.querySelectorAll(".trail-row").length, rowsAll);

// A search saved before 2026-12-18 is ignored; the other filters still restore.
store.set("ntxmtb-filters", JSON.stringify({ regions: [], status: "all", difficulty: "expert", search: "park" }));
const { d: d5 } = await boot();
check("an old saved search is not restored", d5.querySelector("#trail-search").value, "");
check("its other filters still are", activeOf(d5, "difficulty"), ["expert"]);

store.set("ntxmtb-filters", "{not valid json");
const { d: d4 } = await boot();
check("corrupt JSON does not throw, defaults used", activeOf(d4, "filter"), ["all"]);
check("full list after corrupt entry", d4.querySelectorAll(".trail-row").length, rowsAll);

console.log(`\n${fail === 0 ? "ALL PASS" : "FAILURES"}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
