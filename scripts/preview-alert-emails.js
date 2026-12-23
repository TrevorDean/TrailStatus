#!/usr/bin/env node
// Print the alert emails exactly as Resend would receive them, with made-up
// tokens and a real trail, so their wording can be reviewed without sending
// anything. Uses the same builders as the Worker (alerts-store.js), so what is
// printed is what goes out. No network, no D1.
//
//   node scripts/preview-alert-emails.js            # production addresses
//   node scripts/preview-alert-emails.js --staging  # staging's From and links

import { confirmMessage, alertMessage } from "../alerts-store.js";
import { trailName } from "../alerts.js";
import { TRAILS } from "../public/trails.js";

const staging = process.argv.includes("--staging");
const env = staging
  ? { SITE_ORIGIN: "https://ntx-staging.trailstatus.workers.dev", ALERTS_FROM: "NTX Trail Status (staging) <alerts@trailstatus.bike>" }
  : { SITE_ORIGIN: "https://trailstatus.bike", ALERTS_FROM: "North Texas MTB Trail Status <alerts@trailstatus.bike>" };

const picked = ["big-cedar", "erwin-park", "northshore"];
const trail = TRAILS.find((t) => t.key === "erwin-park");
const token = "0123456789abcdef".repeat(4);

function show(title, message) {
  console.log(`\n==================== ${title} ====================`);
  console.log(`From:    ${message.from}`);
  console.log(`To:      ${message.to.join(", ")}`);
  console.log(`Subject: ${message.subject}`);
  for (const [name, value] of Object.entries(message.headers || {})) console.log(`${name}: ${value}`);
  console.log("");
  console.log(message.text);
}

show("1. Confirmation (sent on signup)", confirmMessage(env, null, "rider@example.com", token, picked.map(trailName)));
show("2. Reopening alert", alertMessage(env, {
  email: "rider@example.com",
  manage_token: token,
  trail_key: trail.key,
  trail_name: trail.name,
  city: trail.city,
  url: trail.url,
  status: "Open",
  event_at: new Date().toISOString()
}, env.SITE_ORIGIN));
