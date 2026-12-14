// How old is the newest backup? The first step of the weekly review. Exits 1 if
// it is older than MAX_AGE_H, i.e. the daily job has stopped — healthchecks.io
// should already have emailed about that; this is the belt to its braces.
//
//   node scripts/check-backups.js

import { execFileSync } from "node:child_process";

const REPO = "TrevorDean/TrailStatus-backups";
const MAX_AGE_H = 30; // daily at 09:02 UTC, plus GitHub's schedule drift

const gh = (...a) => JSON.parse(execFileSync("gh", [...a, "-R", REPO], { encoding: "utf8" }));
// publishedAt, not createdAt: a release's createdAt is the date of the commit its
// tag points at (the backups repo's last commit), not when the backup was made.
// Only this project's backups: the same repo also keeps another project's
// weekly `health-*` releases, which must not count as a fresh TrailStatus one.
const list = gh("release", "list", "--limit", "1000", "--json", "tagName,publishedAt")
  .filter((r) => r.tagName.startsWith("backup-"));
if (!list.length) { console.log("NO BACKUPS in", REPO); process.exit(1); }
list.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
const newest = list[0];
const ageH = (Date.now() - Date.parse(newest.publishedAt)) / 3600000;
const { assets } = gh("release", "view", newest.tagName, "--json", "assets");
const mb = (b) => (b / 1e6).toFixed(1) + " MB";

console.log(`${list.length} backups kept. Newest: ${newest.tagName}, ${ageH.toFixed(1)} h old.`);
for (const a of assets) console.log(`  ${a.name.padEnd(48)} ${mb(a.size)}`);
if (ageH > MAX_AGE_H) {
  console.log(`STALE: the daily backup has not run for ${ageH.toFixed(0)} h. Check the Actions tab of ${REPO}.`);
  process.exit(1);
}
console.log("OK");
