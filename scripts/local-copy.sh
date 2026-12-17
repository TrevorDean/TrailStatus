#!/usr/bin/env bash
# Loads the newest daily backup into a local SQLite file, so the weekly review
# (grade, refit, scoreboard) reads it instead of D1 — zero D1 reads, where the
# same three run with --remote cost ~0.6–1M of the 5M/day quota.
#
#   scripts/local-copy.sh                  # newest backup from GitHub releases
#   scripts/local-copy.sh --dir <folder>   # a downloaded copy (the Drive one)
#
# Then:
#   node scripts/grade-predictions.js --db ~/.cache/trailstatus/ntx-history.sqlite
#   node scripts/fit-drying-model.js --db ~/.cache/trailstatus/ntx-history.sqlite --write
#   node scripts/accuracy-scoreboard.js --db ~/.cache/trailstatus/ntx-history.sqlite --write
#
# The copy stops at the backup's 09:02 UTC export. Nothing is lost by that:
# the refit always reads the whole archive and stamps fittedAt with the day its
# data ends, the next grade starts from fittedAt, and the scoreboard re-scores
# everything since the log began — so anything after the copy is picked up
# next time. Run it after 09:30 UTC (3:30 AM Central) to get that day's backup.
#
# Needs: gh (logged in), age, sqlite3, and the private key at
# ~/.config/trailstatus/backup.key (or BACKUP_KEY=path).
set -euo pipefail
REPO=TrevorDean/TrailStatus-backups
KEY="${BACKUP_KEY:-$HOME/.config/trailstatus/backup.key}"
OUT="$HOME/.cache/trailstatus/ntx-history.sqlite"
[ -r "$KEY" ] || { echo "No private key at $KEY (set BACKUP_KEY)"; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ "${1:-}" = "--dir" ]; then
  tag="$2"; cp "$2"/ntx-history-*.sql.gz.age "$work"/
else
  tag=$(gh release list -R "$REPO" --limit 1000 --json tagName -q '[.[].tagName | select(startswith("backup-"))] | sort | last')
  gh release download "$tag" -R "$REPO" -D "$work" --pattern 'ntx-history-*.sql.gz.age'
fi
enc=$(ls "$work"/ntx-history-*.sql.gz.age | head -1)

mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
# One transaction: ~400k single-row INSERTs committed one by one take >10 min.
{ echo "PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; BEGIN;"; age -d -i "$KEY" "$enc" | gunzip; echo "COMMIT;"; } | sqlite3 "$OUT" > /dev/null
[ "$(sqlite3 "$OUT" 'PRAGMA integrity_check')" = ok ] || { echo "integrity_check failed on $OUT"; exit 1; }
echo "Loaded $tag into $OUT"
echo "Its data ends: $(sqlite3 "$OUT" 'SELECT ran_at FROM scrape_runs ORDER BY id DESC LIMIT 1')"
