# Backups

How the TrailStatus data is backed up, on what schedule, how a backup is checked,
and how to restore from one. Set up 2026-12-12; before that there was no copy of
the archive outside Cloudflare.

## Why

Most of the D1 archive (`ntx-history`) can never be rebuilt if it is lost:

| Data | If lost |
| --- | --- |
| `status_events`, `scrape_runs` | **Gone forever.** Trailforks shows only today's status. |
| `rain_hourly` | **Gone forever.** MRMS radar keeps only the newest hour. |
| `forecast_snapshots` | **Gone forever.** A past forecast cannot be fetched again. |
| `prediction_log` | **Gone forever.** It is what the site showed, when. |
| `weather_hourly` | Only the last 92 days can be fetched again; older hours are gone. |
| `trail_state` | Rebuilds from `status_events`. |
| `alert_*` (3 tables) | Personal data (email addresses). Backed up, but kept only 14 days. |
| KV values | The crons rewrite every one within an hour. Not backed up. |
| Code, `trails.js`, `drying-params.js` | In git. Not backed up here. |
| `private/` | Gitignored, one copy on this machine. Copied weekly, encrypted. |

## The three layers

| Layer | What | Protects against | Keeps |
| --- | --- | --- | --- |
| **D1 Time Travel** | Cloudflare's point-in-time restore, always on, nothing to set up | a bad write, a bad migration, a mistyped `DELETE` | 7 days (free plan). Restores **in place only**. |
| **Daily off-site** | GitHub Actions in the private repo `TrevorDean/TrailStatus-backups` | losing the database, or the whole Cloudflare account | 14 daily, 8 weekly, 12 monthly |
| **Weekly local** | `scripts/backup-pull.sh`, run by hand in the weekly review | losing GitHub, or this machine | the newest 8 |

## Schedule

| When | What | Who |
| --- | --- | --- |
| **Daily, 09:02 UTC** (3:02 AM Central; GitHub may start it up to an hour late) | export → check → encrypt → release → prune → report in | automatic |
| Within ~30 h of a missed or failed run | an email | healthchecks.io (and GitHub, on a failure) |
| **Weekly**, step 0 of the weekly review in `private/TODO.md` | `node scripts/check-backups.js`, then `scripts/backup-pull.sh` | the owner |
| **Every December** (next 2027-12) | the restore drill, `scripts/verify-backup.sh`; check the key copies; roll the D1 token before it expires | the owner |

09:02 is chosen to sit just after a 5-minute cron tick in the quietest hour,
because an export blocks the database while it runs (see below).

## How the daily backup runs

The workflow is `.github/workflows/backup.yml` in the **private** backups repo. It
holds no backup logic of its own: it checks out this **public** repo and runs its
scripts, so the code is reviewed and versioned here.

1. **Check out** `TrevorDean/TrailStatus`, set up Node 24 (for `node:sqlite`),
   install `age` from apt and the npm dependencies (`wrangler`).
2. **Export and check** — `node scripts/backup-d1.js --out ../out --prev ../prev/manifest.json`
   (the step before downloads the newest release's `manifest.json` into `prev/`):
   - `wrangler d1 export ntx-history --remote` twice: the main tables into
     `ntx-history-<stamp>.sql`, and the three `alert_*` tables on their own into
     `alerts-<stamp>.sql`.
   - Appends each table's `CREATE INDEX IF NOT EXISTS` from the live schema,
     because a `--table` export leaves the indexes out.
   - Loads each dump into a scratch SQLite file, in **one transaction**.
   - Counts every table in the scratch copy and in the **live** database, the live
     count taken only up to the dump's own newest key so rows written during the
     backup do not cause a false mismatch. Checks every live index is present.
   - **The two big tables are counted incrementally** (since 2026-12-17). Counting
     `weather_hourly` and `rain_hourly` live read every row, ~380k of the backup's
     ~430k reads. The manifest now also records, under `settled`, how many rows the
     dump held at or before a point **72 h before its newest hour** (nothing writes
     further back than 48 h, except a hand-run backfill). The next day's check counts
     live only the rows after yesterday's settled point — a primary-key range per
     trail, a few thousand reads — and adds yesterday's settled count. If that does
     not match the dump it **falls back to the full count**, and only a full-count
     mismatch fails the run. **Sundays (UTC), `--full`, and any run without a usable
     previous manifest count in full.** The console table's `counted` column says
     which was used. Checked against live on 2026-12-17: identical totals at ~1,500
     reads per table instead of 270k and 105k.
   - Writes `manifest.json`: when it ran, how long each export took
     (`exportSeconds`), and per file the tables, row counts, newest keys and
     indexes, plus the live counts it was checked against.
   - **Exits 1 on any mismatch in an append-only table**, so a bad copy fails the
     run and never becomes the newest backup. A difference in a table that is
     updated in place (`trail_state`) is only a warning.
3. **Compress and encrypt** each `.sql` with `gzip -9`, then `age` to the public
   key in `scripts/backup-recipient.txt`. The plain SQL never leaves the runner.
4. **Publish** one GitHub release `backup-YYYY-MM-DD` (UTC date) with the two
   `.sql.gz.age` files and `manifest.json`. A second run on the same day replaces
   the first. The built-in `GITHUB_TOKEN` writes it, so there is no PAT to expire.
5. **Prune** — `node scripts/backup-prune.js --repo …`:
   - keeps the newest 14 releases, the first of each week for 8 weeks and the
     first of each month for 12 months, counted from the date in the tag, so a
     missed day does not shift the weeks or months;
   - deletes the `alerts-*` file from every release older than **14 days**, so an
     unsubscribed address leaves every backup within two weeks. The privacy notes
     in `public/index.html` promise this.
6. **Report in** to healthchecks.io (`HC_PING_URL`), or to `HC_PING_URL/fail` if
   any step failed.

First run, 2026-12-12 04:28 UTC: 1 min 13 s end to end, main export 10.4 s,
alerts export 2.7 s, 6.2 MB encrypted (about 103 MB of SQL).

**The backups repo also holds another project's backups.** A second workflow
there, `health-backup.yml`, exports the owner's private Daily Trifecta database
weekly as `health-YYYY-MM-DD` releases, reusing this token and this age key
(added 2026-12-13). Every tool here ignores them: `backup-prune.js` keeps any tag
that isn't `backup-…`, `check-backups.js`, `backup-pull.sh` and
`verify-backup.sh` only look at `backup-…` tags. That workflow prunes its own.

## How a backup is checked

| Check | Where | When |
| --- | --- | --- |
| Row counts and newest keys against the live database, all indexes present | `backup-d1.js` | every run, before anything is kept |
| Nothing arrived in 30 h (1 day + 6 h grace) | healthchecks.io check "TrailStatus backup" | continuously |
| Age of the newest backup; exits 1 past 30 h | `node scripts/check-backups.js` | weekly |
| Full restore drill (below) | `scripts/verify-backup.sh` | yearly, and after changing any backup script |

**The restore drill** — `scripts/verify-backup.sh [tag | --dir folder]`, with no
argument the newest release. It decrypts the backup into a scratch SQLite file
(never into D1), then:

1. `PRAGMA integrity_check` must say `ok`;
2. every table's row count and newest key, and every index, must match `manifest.json`;
3. `fit-drying-model.js` on the restored copy must print exactly what it prints on the live database;
4. `grade-predictions.js` likewise.

Steps 3–4 are the real proof: the project's own consumers of the data get the
same answers from the backup as from the live database. They read the restored
file through `--db <file.sqlite>`, which `query()` in `scripts/build-episodes.js`
understands. The drill reads ~0.6M D1 rows and writes none — see the read budget below. It must end with
`RESTORE DRILL PASSED`. First run 2026-12-12, on the GitHub copy: passed.

## The weekly local copy

```bash
node scripts/check-backups.js
BACKUP_DEST=<folder synced by the Google Drive app> scripts/backup-pull.sh
```

`backup-pull.sh` downloads the newest release into `$BACKUP_DEST/<tag>/`, adds
`private-<date>.tar.gz.age` (the whole `private/` directory, encrypted to the same
key), and deletes all but the newest 8 tag folders. The folder is synced by Google
Drive for desktop as a **My Computer** folder (it shows under **Computers** on
drive.google.com, not My Drive), so the Drive app must be running for the copy to
leave the machine. The real path is in `private/TODO.md`; `BACKUP_DEST` has no
default so that no personal path lives in this public repo.

Skipping a week loses nothing from the database — GitHub keeps every daily
backup — but `private/` is copied only when this runs.

## The encryption key

- **Public key**: `scripts/backup-recipient.txt`. Safe to publish; it can only encrypt.
- **Private key**: `~/.config/trailstatus/backup.key` in WSL, **plus a copy in the
  owner's password manager and on paper.** It is the only thing that can read any
  backup. If every copy is lost, every backup is unreadable.
- It is a classic X25519 key (`age-keygen -pq=false`). age 1.4's default
  post-quantum key cannot be read by older `age`, including Ubuntu's apt one on the
  runner. That is why `age -d` prints a warning that the file "could be decrypted by
  a future quantum computer"; the warning is expected.
- To check a stored copy still matches: `age-keygen -y <keyfile>` must print the
  same `age1…` line as `scripts/backup-recipient.txt`.

## Cost

- **Reads**: the live row counts — ~0.05M D1 rows on an incremental day, ~0.45M on a
  full-count day (Sundays) at today's size; the free tier allows **5M a day, account-wide, reset at 00:00 UTC**.

### The read budget — this one bit on 2026-12-12

Testing this setup read the account out: **D1 reads were blocked from 16:31 UTC to
midnight** ("D1 row read requests are temporarily blocked"). Cloudflare had warned at
91% by 05:00 UTC. `wrangler d1 insights ntx-history --timePeriod 1d --sort-by reads`
showed where the 5.9M went: ~4.5M from one morning of backup testing (four test
exports with their live counts, the inventory query, three model fits, two restore
drills), on top of the Worker's own ~1M a day.

What each thing costs, at the archive's size on 2026-12-12 (it grows):

| What | D1 rows read |
| --- | --- |
| The Worker, all crons, a whole day | ~1.1M (~0.85M of it the hourly predictions); expected ~0.35M from 2026-12-17, when the predictions started caching settled weather rows in KV |
| One daily backup (`backup-d1.js`) | ~0.45M with a full count (Sundays), ~0.05M incremental (other days, from 2026-12-17) — the live row counts; the export itself barely registers |
| One `fit-drying-model.js --remote` | ~0.4M (all of `weather_hourly` and `rain_hourly`) |
| One `grade-predictions.js --remote` | ~0.2M |
| One restore drill (`verify-backup.sh`) | ~0.6M (a fit and a grade on live) |

So a normal day was ~1.6M (about a third) and a weekly review day ~2.2M; from 2026-12-17
a normal day should be ~0.4–0.5M, and the review runs on `scripts/local-copy.sh`'s copy
at no D1 cost. **Do not run more than one backup test, drill or
refit-and-grade cycle in the same UTC day**, and check `rows_read_24h` in
`npx wrangler d1 info ntx-history` first when doing anything heavy. A restored copy
(`--db file.sqlite` on the fit and grader) costs no D1 reads at all — iterate on that.

While reads are blocked the site itself still works (status, weather and estimates
are all served from KV), but the archive does not:
- `recordStatusChanges()` reads `trail_state` first, so **no heartbeat and no
  transition is written**: a permanent hole in `scrape_runs`, and any change in the
  window is recorded at the first run after reset, with that run's time. A trail that
  closed and reopened inside the window is lost.
- `rain_hourly` misses its MRMS hours; the NBM fill repairs them (up to 46 h back) once
  reads return, so those hours are `source = 'nbm'`.
- `weather_hourly` catches up its 48 h on its own. Estimates stay frozen at the last
  good run.

Workers Paid ($5/month, 25 billion reads) lifts the block at once.
- **Writes**: none to D1.
- **Database blocked** ~13 s a day in total (exports block every other query while
  they run). Watch `exportSeconds` in `manifest.json` as the archive grows; no
  5-minute heartbeat was lost in the first runs.
- **Storage**: ~34 releases of ~6 MB each in GitHub; 8 folders of ~9 MB on Drive.

## Restoring

**A bad write, noticed within 7 days** — in place, and itself undoable:

```bash
npx wrangler d1 time-travel info ntx-history --timestamp=2026-12-12T08:00:00Z    # find the bookmark before the damage
npx wrangler d1 time-travel restore ntx-history --timestamp=2026-12-12T08:00:00Z # prints a bookmark to undo THIS restore
```

Everything written after that moment is lost too. Status transitions reappear on
the next tick; weather and rain catch up 48 h / 46 h on their own.

**The database or the account is gone** — from the newest release, or from the Drive
copy if GitHub is gone too:

1. **Switch the Cloudflare account to Workers Paid for the month.** A full restore is
   ~650k row writes. The free tier allows 100k a day **across the whole account**,
   so on the free plan it would take a week and block the live archive the whole
   time (the 2026-09-04 outage).
2. `npx wrangler d1 create ntx-history` and `npx wrangler kv namespace create TRAIL_CACHE`.
   Put the new ids in `wrangler.toml` (both envs) **and** `KV_NAMESPACE_ID` in
   `scripts/update-trail-status.js`.
3. Decrypt and load:
   ```bash
   age -d -i ~/.config/trailstatus/backup.key ntx-history-*.sql.gz.age | gunzip > restore.sql
   npx wrangler d1 execute ntx-history --remote --file restore.sql
   ```
   **Do not apply migrations first.** The dump carries every `CREATE TABLE`, the
   indexes, and `d1_migrations` itself, so later migrations still know where they
   stand. Do the same for `alerts-*` if the release still has one.
4. Check it: compare counts against the release's `manifest.json`, or
   `npm run history -- --remote`.
5. A new account also means a new `CLOUDFLARE_API_TOKEN` (KV write) in this repo's
   secrets, a new `CLOUDFLARE_D1_BACKUP_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the
   backups repo, `npx wrangler login`, then `npm run deploy`. KV refills itself
   within the hour.

To restore `private/`: `age -d -i <key> private-*.tar.gz.age | tar xz`.

## Secrets and config that cannot be backed up — how to recreate each

| Item | Where it lives | What it needs | Notes |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | TrailStatus repo, Actions secret | Account › Workers KV Storage › Edit | the scraper's KV writes |
| GitHub PAT (fine-grained) | the two cron-job.org status jobs | TrailStatus: Actions read & write | expires ~2027-08-10; rotation in `private/TODO.md` |
| cron-job.org jobs (2) | cron-job.org account | POST `workflow_dispatch` for batch 1 and 2 | settings in `private/TODO_cron_change.md` |
| `CLOUDFLARE_D1_BACKUP_TOKEN` | backups repo, Actions secret | Account › D1 › Edit (export needs Edit) | separate from the KV token so each can be rotated alone |
| `CLOUDFLARE_ACCOUNT_ID` | backups repo, Actions secret | — | |
| `HC_PING_URL` | backups repo, Actions secret | — | shown on the healthchecks.io check; anyone with it can report a backup as done |
| healthchecks.io check | healthchecks.io account | "TrailStatus backup", period 1 day, grace 6 h, email integration | |
| Google Drive sync | Google Drive for desktop | the backup folder added under Preferences › My Computer | |
| `RESEND_API_KEY` | Worker secret, prod and staging | Resend sending key | not set yet (alerts unlaunched) |
| age private key | WSL + password manager + paper | — | **the only thing that can read the backups** |
| wrangler login | WSL, OAuth | `npx wrangler login` | — |

## Files

| File | Repo | Role |
| --- | --- | --- |
| `.github/workflows/backup.yml` | backups (private) | the daily schedule and steps |
| `scripts/backup-d1.js` | TrailStatus | export, index fix-up, check against live, manifest |
| `scripts/backup-prune.js` | TrailStatus | retention and the 14-day alerts removal |
| `scripts/backup-check.js` | TrailStatus | checks one restored file against its manifest (used by the drill) |
| `scripts/verify-backup.sh` | TrailStatus | the restore drill |
| `scripts/backup-pull.sh` | TrailStatus | the weekly local copy, plus encrypted `private/` |
| `scripts/check-backups.js` | TrailStatus | age of the newest backup |
| `scripts/backup-recipient.txt` | TrailStatus | the public key |
| `verify/verify-backup.mjs` | TrailStatus | tests for pruning, alerts removal, the dump comparison and fingerprinting |

## Lessons from building it

- **`wrangler d1 export` blocks every other query while it runs** — ~10 s for the
  main file today. Hence the quiet-hour schedule and `exportSeconds` in the manifest.
- **`--table` exports leave out the indexes.** `backup-d1.js` adds them back and checks.
- **Loading a dump needs ONE transaction.** ~400k INSERTs committed one at a time took
  over ten minutes; in one transaction, seconds.
- **A GitHub release's `createdAt` is not when it was made** — it is the date of the
  commit its tag points at, the same commit for every backup. `gh release list
  --limit 1` sorts by it, so "newest" was arbitrary, and the first backup read 2.5 h
  old minutes after it ran. The scripts pick the newest by tag name
  (`backup-YYYY-MM-DD` sorts by date) and measure age from `publishedAt`.
- **A row count alone is not proof.** The drill also runs the model fit and the
  grader on the restored copy, because those are what the data is for.
