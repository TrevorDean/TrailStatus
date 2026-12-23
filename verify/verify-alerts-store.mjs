// The alert rollout limits and the send delay, run against a real SQLite
// database built from the migrations (node:sqlite behind a small D1-shaped
// wrapper). verify-alerts.mjs tests the pure decisions; this tests the SQL and
// the handlers that apply them, which is where the 50-address cap, the expired-
// link rule and "only reopenings that stuck" actually live.
//
// No network: the Resend call is a recorded stub. Exits non-zero on failure.

import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { handleSubscribe, sendReopenAlerts } from "../alerts-store.js";
import { MAX_SUBSCRIBERS, CONFIRM_TTL_H } from "../alerts.js";

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}${ok ? "" : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

// Just enough of the D1 binding: prepare().bind().all()/run(), and batch().
function fakeD1(sqlite) {
  const statement = (sql, params = []) => ({
    bind: (...args) => statement(sql, args),
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...params);
      return { meta: { changes: Number(r.changes) } };
    },
    _exec: () => {
      const stmt = sqlite.prepare(sql);
      if (/^\s*select/i.test(sql)) return { results: stmt.all(...params), meta: { changes: 0 } };
      return { results: [], meta: { changes: Number(stmt.run(...params).changes) } };
    }
  });
  return {
    prepare: (sql) => statement(sql),
    batch: async (list) => {
      sqlite.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };
}

function freshDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  return sqlite;
}

const subscribe = (env, email, trails) =>
  handleSubscribe(
    new Request("https://trailstatus.bike/api/alerts/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, trails })
    }),
    env
  );

// ---------------------------------------------------------------------------
console.log("=== the 50-address cap ===");
{
  const sqlite = freshDb();
  const env = { TRAIL_HISTORY: fakeD1(sqlite) }; // no RESEND_API_KEY: nothing is mailed
  const now = new Date().toISOString();
  const add = sqlite.prepare(
    "INSERT INTO alert_subscribers (email, confirm_token, manage_token, confirmed_at, created_at, last_signup_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  for (let i = 0; i < MAX_SUBSCRIBERS - 1; i++) add.run(`rider${i}@example.com`, null, `m${i}`, now, now, now);

  check("the cap is 50", MAX_SUBSCRIBERS, 50);
  check("the 50th address gets in", (await subscribe(env, "fiftieth@example.com", ["big-cedar"])).status, 202);
  const turnedAway = await subscribe(env, "late@example.com", ["big-cedar"]);
  check("the 51st is turned away", turnedAway.status, 409);
  check("and told the list is full", (await turnedAway.json()).error, "full");
  check("and nothing was stored for it", sqlite.prepare("SELECT COUNT(*) n FROM alert_subscribers WHERE email = 'late@example.com'").get().n, 0);
  check("someone already on the list can still change trails",
    (await subscribe(env, "rider3@example.com", ["erwin-park", "northshore"])).status, 202);
  check("and their new trails are stored",
    sqlite.prepare("SELECT trail_key FROM alert_subscriptions WHERE email = 'rider3@example.com' ORDER BY trail_key").all().map((r) => r.trail_key),
    ["erwin-park", "northshore"]);
  check("a 4th trail is refused", (await subscribe(env, "rider3@example.com", ["big-cedar", "erwin-park", "northshore", "marion-sansom"])).status, 400);

  // A pending address whose link expired no longer holds a place.
  const old = new Date(Date.now() - (CONFIRM_TTL_H + 1) * 3600 * 1000).toISOString();
  sqlite.prepare("UPDATE alert_subscribers SET confirmed_at = NULL, confirm_token = 'oldtoken', created_at = ? WHERE email = 'fiftieth@example.com'").run(old);
  check("an expired pending address frees its place", (await subscribe(env, "newcomer@example.com", ["big-cedar"])).status, 202);
  check("now the list is full again", (await subscribe(env, "another@example.com", ["big-cedar"])).status, 409);
  check("and the expired one, coming back, is turned away too", (await subscribe(env, "fiftieth@example.com", ["big-cedar"])).status, 409);
}

console.log("\n=== an expired link is replaced on re-signup ===");
{
  const sqlite = freshDb();
  const env = { TRAIL_HISTORY: fakeD1(sqlite) };
  const old = new Date(Date.now() - (CONFIRM_TTL_H + 1) * 3600 * 1000).toISOString();
  sqlite.prepare(
    "INSERT INTO alert_subscribers (email, confirm_token, manage_token, confirmed_at, created_at, last_signup_at) VALUES (?, ?, ?, NULL, ?, ?)"
  ).run("slow@example.com", "oldtoken", "keepme", old, old);
  check("the re-signup is accepted", (await subscribe(env, "slow@example.com", ["big-cedar"])).status, 202);
  const row = sqlite.prepare("SELECT confirm_token, manage_token, created_at FROM alert_subscribers WHERE email = 'slow@example.com'").get();
  check("it gets a new confirmation token", row.confirm_token !== "oldtoken" && row.confirm_token.length === 64, true);
  check("and a fresh created_at, so the new link is not born expired", row.created_at > old, true);
  check("the manage token is kept", row.manage_token, "keepme");
}

// ---------------------------------------------------------------------------
console.log("\n=== the send delay ===");
{
  const sqlite = freshDb();
  const mails = [];
  const fakeFetch = async (url, options) => {
    mails.push(...JSON.parse(options.body));
    return { ok: true, json: async () => ({ data: [] }) };
  };
  const env = { TRAIL_HISTORY: fakeD1(sqlite), RESEND_API_KEY: "test", SITE_ORIGIN: "https://trailstatus.bike" };
  const T = Date.parse("2026-12-22T18:00:00.000Z");
  const at = (min) => new Date(T + min * 60 * 1000).toISOString();
  const addEvent = sqlite.prepare("INSERT INTO status_events (trail_key, prev_status, status, observed_at) VALUES (?, ?, ?, ?)");
  sqlite.prepare(
    "INSERT INTO alert_subscribers (email, confirm_token, manage_token, confirmed_at, created_at, last_signup_at) VALUES ('fan@example.com', NULL, 'tok', ?, ?, ?)"
  ).run(at(-999), at(-999), at(-999));
  for (const key of ["erwin-park", "northshore"]) {
    sqlite.prepare("INSERT INTO alert_subscriptions (email, trail_key) VALUES ('fan@example.com', ?)").run(key);
  }

  // Erwin Park closes, then reopens at minute 0. Northshore reopens at minute 0 by
  // mistake and is shut again at minute 5.
  addEvent.run("erwin-park", "Open", "Closed", at(-600));
  addEvent.run("erwin-park", "Closed", "Open", at(0));
  addEvent.run("northshore", "Open", "Closed", at(-600));
  addEvent.run("northshore", "Closed", "Open", at(0));

  let r = await sendReopenAlerts(env, new Date(T + 1 * 60 * 1000), fakeFetch);
  check("1 minute after the reopening, nothing is sent", mails.length, 0);

  addEvent.run("northshore", "Open", "Closed", at(5));
  r = await sendReopenAlerts(env, new Date(T + 5 * 60 * 1000), fakeFetch);
  check("on the next tick, Erwin Park (still open) is sent", mails.map((m) => m.subject), ["Erwin Park is open again"]);
  check("Northshore, shut again, is not", mails.some((m) => /Northshore/i.test(m.subject)), false);

  await sendReopenAlerts(env, new Date(T + 10 * 60 * 1000), fakeFetch);
  check("a later tick does not send Erwin Park twice", mails.length, 1);

  addEvent.run("northshore", "Closed", "Open", at(12));
  await sendReopenAlerts(env, new Date(T + 15 * 60 * 1000), fakeFetch);
  check("Northshore's real reopening is sent once it has stuck", mails.map((m) => m.subject).sort(),
    ["Erwin Park is open again", "Northshore is open again"].sort());

  await sendReopenAlerts(env, new Date(T + 2 * 3600 * 1000), fakeFetch);
  check("past the lookback window nothing is re-sent", mails.length, 2);
  check("every mail went to the subscriber", mails.every((m) => m.to[0] === "fan@example.com"), true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
