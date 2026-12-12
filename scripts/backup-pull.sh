#!/usr/bin/env bash
# The weekly second copy: downloads the newest backup from the private backups
# repo and adds an encrypted copy of private/ (git-ignored, otherwise on one disk
# only), into a folder that a sync client carries off this machine.
#
#   BACKUP_DEST=/path/to/synced/folder scripts/backup-pull.sh
#
# BACKUP_DEST is deliberately not defaulted: a personal path does not belong in
# a public repo. The weekly todo in private/TODO.md has the full command.
# Encrypts with the PUBLIC key only (scripts/backup-recipient.txt), so this
# needs no secret. Keeps the newest KEEP sets.
set -euo pipefail
REPO=TrevorDean/TrailStatus-backups
KEEP=8
: "${BACKUP_DEST:?set BACKUP_DEST to the synced folder}"
cd "$(dirname "$0")/.."

tag=$(gh release list -R "$REPO" --limit 1000 --json tagName -q '[.[].tagName | select(startswith("backup-"))] | sort | last')
dest="$BACKUP_DEST/$tag"
mkdir -p "$dest"
gh release download "$tag" -R "$REPO" -D "$dest" --skip-existing
tar -czf - private | age -R scripts/backup-recipient.txt > "$dest/private-$(date +%F).tar.gz.age"
echo "Copied $tag and private/ to $dest:"
ls -la "$dest"

ls -1d "$BACKUP_DEST"/backup-* | sort | head -n -"$KEEP" | while read -r old; do
  echo "Removing old copy $old"; rm -rf -- "$old"
done
