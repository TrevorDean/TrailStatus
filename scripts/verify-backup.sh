#!/usr/bin/env bash
# The restore drill: proves a backup can actually be read back and is complete.
# Read-only against Cloudflare — the backup is restored into a scratch SQLite
# file on this machine, never into D1 (a full restore there costs ~650k writes,
# six days of the free tier's account-wide limit).
#
#   scripts/verify-backup.sh            # the newest backup
#   scripts/verify-backup.sh backup-2026-12-12
#   scripts/verify-backup.sh --dir <folder>   # a downloaded copy (the Drive one)
#
# Needs: gh (logged in), age, sqlite3, and the private key at
# ~/.config/trailstatus/backup.key (or BACKUP_KEY=path).
#
# Checks, in order — any failure exits non-zero:
#   1. it decrypts and loads, and PRAGMA integrity_check is "ok";
#   2. every table's row count and newest key match manifest.json, which
#      recorded both the dump and the LIVE database at backup time;
#   3. fit-drying-model.js on the restored copy prints exactly what it prints
#      on the live database;
#   4. grade-predictions.js likewise.
# 3 and 4 run the project's real consumers over the copy. A difference there
# is reported with its diff: data written to the live database since the backup
# (a new closure, say) can explain it; anything else is a broken backup.
set -euo pipefail
REPO=TrevorDean/TrailStatus-backups
KEY="${BACKUP_KEY:-$HOME/.config/trailstatus/backup.key}"
cd "$(dirname "$0")/.."
[ -r "$KEY" ] || { echo "No private key at $KEY (set BACKUP_KEY)"; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ "${1:-}" = "--dir" ]; then
  # A copy already on disk — e.g. the Google Drive one, if GitHub is gone.
  tag="$2"; cp "$2"/*.age "$2"/manifest.json "$work"/
else
  tag="${1:-$(gh release list -R "$REPO" --limit 1000 --json tagName -q '[.[].tagName | select(startswith("backup-"))] | sort | last')}"
  gh release download "$tag" -R "$REPO" -D "$work"
fi
echo "== Restoring $tag"

restore() { # <part>
  local enc
  enc=$(ls "$work"/"$1"-*.sql.gz.age 2>/dev/null | head -1) || true
  [ -n "$enc" ] || { echo "   (no $1 file in this backup)"; return 1; }
  age -d -i "$KEY" "$enc" | gunzip > "$work/$1.sql"
  # One transaction: ~400k single-row INSERTs committed one by one take >10 min.
  { echo "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN;"; cat "$work/$1.sql"; echo "COMMIT;"; } | sqlite3 "$work/$1.sqlite" > /dev/null
  node scripts/backup-check.js --manifest "$work/manifest.json" --db "$work/$1.sqlite" --part "$1"
}
echo "== 1-2. Decrypt, load, integrity and counts"
restore ntx-history
restore alerts || true

same() { # <label> <file-a> <file-b>
  if diff -q "$2" "$3" >/dev/null; then echo "   PASS: $1 identical on the backup and the live database"
  else echo "   DIFFERS: $1 (backup < > live):"; diff "$2" "$3" | head -40; return 1; fi
}
status=0
echo "== 3. fit-drying-model.js: backup vs live"
node scripts/fit-drying-model.js --db "$work/ntx-history.sqlite" > "$work/fit-backup.txt"
node scripts/fit-drying-model.js --remote > "$work/fit-live.txt"
same "fit-drying-model.js output" "$work/fit-backup.txt" "$work/fit-live.txt" || status=1

echo "== 4. grade-predictions.js: backup vs live"
node scripts/grade-predictions.js --db "$work/ntx-history.sqlite" | tail -n +2 > "$work/grade-backup.txt"
node scripts/grade-predictions.js --remote | tail -n +2 > "$work/grade-live.txt"
same "grade-predictions.js report" "$work/grade-backup.txt" "$work/grade-live.txt" || status=1

[ $status -eq 0 ] && echo "== RESTORE DRILL PASSED for $tag" || echo "== Counts passed; see the differences above for $tag"
exit $status
