// Verifies public/move-origin.js: the old address redirects to trailstatus.bike
// carrying favourites and filters in the fragment, and the new address writes
// them back without ever overwriting its own.
//
// No jsdom: the file is a classic script, run here in a node:vm context with
// fake location / localStorage / history, so the redirect target can be read
// instead of attempted. Exits NON-ZERO on failure.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync("public/move-origin.js", "utf8");

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

function run(url, stored = {}, { storageThrows = false } = {}) {
  const u = new URL(url);
  const store = { ...stored };
  const out = { replacedWith: null, cleanedTo: null, store };
  const localStorage = {
    getItem: (k) => { if (storageThrows) throw new Error("blocked"); return k in store ? store[k] : null; },
    setItem: (k, v) => { if (storageThrows) throw new Error("blocked"); store[k] = String(v); }
  };
  const location = {
    hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash,
    replace: (to) => { out.replacedWith = to; }
  };
  const history = { replaceState: (_s, _t, to) => { out.cleanedTo = to; } };
  vm.runInNewContext(SOURCE, { location, localStorage, history, JSON, Object, Array, encodeURIComponent, decodeURIComponent });
  return out;
}

const FAVS = JSON.stringify(["big-cedar", "northshore"]);
const FILTERS = JSON.stringify({ view: "list", regions: ["fort-worth"], status: "all", difficulty: "all", search: "" });
const OLD = "https://ntx.trailstatus.workers.dev/";

console.log("=== the old address ===");
{
  const r = run(OLD, { "ntxmtb-favorites": FAVS, "ntxmtb-filters": FILTERS });
  check("redirects to trailstatus.bike", r.replacedWith?.startsWith("https://trailstatus.bike/#carry="), true);
  // Round-trip the carried settings through the new address.
  const back = run(r.replacedWith);
  check("favourites arrive intact", back.store["ntxmtb-favorites"], FAVS);
  check("filters arrive intact", back.store["ntxmtb-filters"], FILTERS);
  check("the fragment is stripped once read", back.cleanedTo, "/");

  check("nothing saved: a plain redirect, no fragment", run(OLD).replacedWith, "https://trailstatus.bike/");
  check("path and query are kept", run("https://ntx.trailstatus.workers.dev/?x=1").replacedWith, "https://trailstatus.bike/?x=1");
  check("storage blocked: still redirects, without settings",
    run(OLD, {}, { storageThrows: true }).replacedWith, "https://trailstatus.bike/");
  check("a corrupt saved favourite is left behind, not carried",
    run(OLD, { "ntxmtb-favorites": "{oops", "ntxmtb-filters": FILTERS }).replacedWith.includes("favorites"), false);
}

console.log("\n=== the new address ===");
{
  const carried = (obj) => "https://trailstatus.bike/#carry=" + encodeURIComponent(JSON.stringify(obj));
  const mine = JSON.stringify(["cameron-park"]);
  const r = run(carried({ "ntxmtb-favorites": FAVS }), { "ntxmtb-favorites": mine });
  check("never overwrites favourites already saved here", r.store["ntxmtb-favorites"], mine);

  // script.js does not guard its favourites parse, so a non-array must not land.
  check("a non-array favourite is refused",
    run(carried({ "ntxmtb-favorites": JSON.stringify({ a: 1 }) })).store["ntxmtb-favorites"], undefined);
  check("a favourite list holding a non-string is refused",
    run(carried({ "ntxmtb-favorites": JSON.stringify([1, 2]) })).store["ntxmtb-favorites"], undefined);
  check("an unknown key is ignored", Object.keys(run(carried({ evil: "x" })).store), []);
  const bad = run("https://trailstatus.bike/#carry=%7Bnot-json");
  check("a garbled fragment writes nothing", Object.keys(bad.store), []);
  check("...and is still stripped", bad.cleanedTo, "/");

  const plain = run("https://trailstatus.bike/");
  check("an ordinary visit does nothing", [plain.replacedWith, plain.cleanedTo, Object.keys(plain.store)], [null, null, []]);
  check("another fragment is left alone", run("https://trailstatus.bike/#map").cleanedTo, null);
  check("staging never redirects", run("https://ntx-staging.trailstatus.workers.dev/").replacedWith, null);
  check("local dev never redirects", run("http://localhost:8788/").replacedWith, null);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
