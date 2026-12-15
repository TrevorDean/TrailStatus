// worker.js hands every path it does not route to env.ASSETS.fetch(). Until
// 2026-12-15 wrangler.toml declared no ASSETS binding, so env.ASSETS was
// undefined and any missing file crashed the Worker (Cloudflare error 1101,
// served as a 500) instead of answering 404. This pins the binding in BOTH
// environments, and checks the Worker still uses the same name.
//
// No jsdom, no network: reads the two files as text. Exits NON-ZERO on failure.
import { readFileSync } from "node:fs";

const toml = readFileSync("wrangler.toml", "utf8");
const worker = readFileSync("worker.js", "utf8");

let pass = 0, fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

// The body of a [table] up to the next table header.
const table = (name) => {
  const start = toml.indexOf(`[${name}]`);
  if (start < 0) return null;
  const rest = toml.slice(start + name.length + 2);
  const next = rest.search(/^\[/m);
  return next < 0 ? rest : rest.slice(0, next);
};
const bindingOf = (body) => body?.match(/^\s*binding\s*=\s*"([^"]+)"/m)?.[1] ?? null;

console.log("=== the assets binding ===");
check("production [assets] binds ASSETS", bindingOf(table("assets")), "ASSETS");
check("staging [env.staging.assets] binds ASSETS", bindingOf(table("env.staging.assets")), "ASSETS");
check("worker.js falls back to env.ASSETS.fetch", /env\.ASSETS\.fetch\(request\)/.test(worker), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
