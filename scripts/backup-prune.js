// Prunes old backups in the private backups repo (run by its workflow after each
// upload, with GH_TOKEN set). Each backup is one GitHub release tagged
// backup-YYYY-MM-DD.
//
//   node scripts/backup-prune.js --repo TrevorDean/TrailStatus-backups [--dry-run]
//
// Keeps: every backup from the last KEEP_DAILY days, the first backup of each of
// the last KEEP_WEEKLY weeks, and the first of each of the last KEEP_MONTHLY
// months. "First of the week/month" rather than "Sunday" / "the 1st", so a run
// GitHub skipped on that exact day does not leave the period with no backup.
//
// Separately, the alerts file (subscribers' email addresses) is deleted from
// every release older than ALERT_KEEP_DAYS, whatever else is kept — so a person
// who unsubscribes is gone from every backup within two weeks.

import { execFileSync } from "node:child_process";
import { ALERT_KEEP_DAYS } from "./backup-d1.js";

export const KEEP_DAILY = 14, KEEP_WEEKLY = 8, KEEP_MONTHLY = 12;
const DAY = 86400000;

const dateOf = (tag) => /^backup-(\d{4}-\d{2}-\d{2})$/.exec(tag)?.[1] ?? null;
const ageDays = (date, today) => Math.round((Date.parse(today) - Date.parse(date)) / DAY);
// Monday-based week id, so all of one week's backups share it.
const weekOf = (date) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
};

// Pure: which tags to keep, given every backup tag and today's date (YYYY-MM-DD).
// Tags that are not backups are always kept.
export function keepSet(tags, today) {
  const dated = tags.map((t) => ({ t, d: dateOf(t) })).filter((x) => x.d).sort((a, b) => a.d.localeCompare(b.d));
  const keep = new Set(tags.filter((t) => !dateOf(t)));
  const firstOf = (key) => {
    const seen = new Map();
    for (const x of dated) if (!seen.has(key(x.d))) seen.set(key(x.d), x);
    return [...seen.values()];
  };
  for (const x of dated) if (ageDays(x.d, today) < KEEP_DAILY) keep.add(x.t);
  for (const x of firstOf(weekOf)) if (ageDays(x.d, today) < KEEP_WEEKLY * 7) keep.add(x.t);
  for (const x of firstOf((d) => d.slice(0, 7))) if (ageDays(x.d, today) < KEEP_MONTHLY * 31) keep.add(x.t);
  return keep;
}

// Pure: of the kept tags, which must lose their alerts file.
export function stripAlerts(tags, today) {
  return tags.filter((t) => dateOf(t) && ageDays(dateOf(t), today) >= ALERT_KEEP_DAYS);
}

if (process.argv[1]?.endsWith("backup-prune.js")) {
  const repo = process.argv[process.argv.indexOf("--repo") + 1];
  const dry = process.argv.includes("--dry-run");
  if (!repo || repo.startsWith("--")) throw new Error("usage: node scripts/backup-prune.js --repo owner/name [--dry-run]");
  const gh = (...a) => execFileSync("gh", [...a, "-R", repo], { encoding: "utf8" });
  const today = new Date().toISOString().slice(0, 10);
  const tags = JSON.parse(gh("release", "list", "--limit", "1000", "--json", "tagName")).map((r) => r.tagName);
  const keep = keepSet(tags, today);
  for (const t of tags.filter((t) => !keep.has(t))) {
    console.log(`${dry ? "would delete" : "deleting"} release ${t}`);
    if (!dry) gh("release", "delete", t, "--cleanup-tag", "-y");
  }
  for (const t of stripAlerts([...keep], today)) {
    const assets = JSON.parse(gh("release", "view", t, "--json", "assets")).assets.map((a) => a.name);
    for (const a of assets.filter((n) => n.startsWith("alerts-"))) {
      console.log(`${dry ? "would remove" : "removing"} ${a} from ${t} (alert emails are kept ${ALERT_KEEP_DAYS} days)`);
      if (!dry) gh("release", "delete-asset", t, a, "-y");
    }
  }
  console.log(`${keep.size} release(s) kept.`);
}
