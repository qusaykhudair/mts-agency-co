#!/usr/bin/env bash
#
# Restores a daily snapshot (store-YYYY-MM-DD.db.gz, the file the store e-mails you or keeps in data/backups)
# into the live MTS store. The database it replaces is kept next to it, and put back if the store
# does not start with the restored one.
#
#   sudo bash /tmp/restore-db.sh /tmp/store-2026-12-04.db.gz
#
set -euo pipefail

FILE="${1:-}"
APP_NAME="mts-agency"
APP_USER="${APP_USER:-${SUDO_USER:-}}"

die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ -n "$FILE" ] || die "usage: sudo bash restore-db.sh /path/to/store-YYYY-MM-DD.db.gz"
[ -f "$FILE" ] || die "file not found: $FILE"
[ "$(id -u)" -eq 0 ] || die "run it with sudo"
[ -n "$APP_USER" ] && [ "$APP_USER" != "root" ] || die "run it through sudo from your normal user (or: sudo APP_USER=qusay bash $0 ...)"

BASE="$(getent passwd "$APP_USER" | cut -d: -f6)/apps/$APP_NAME"
DATA="$BASE/data"
[ -d "$DATA" ] || die "$DATA does not exist - run mts-server-setup.sh first"
PORT="$(grep -m1 '^PORT=' "$BASE/app/.env" | cut -d= -f2)"
[ -n "$PORT" ] || die "PORT not found in $BASE/app/.env"

echo "==> Checking the snapshot"
gunzip -t "$FILE" || die "the file is not a valid .gz archive"
TMP="$DATA/restore.tmp.db"
gunzip -c "$FILE" > "$TMP"
head -c 15 "$TMP" | grep -q 'SQLite format 3' || { rm -f "$TMP"; die "the file inside is not a SQLite database"; }
chown "$APP_USER:$APP_USER" "$TMP"
echo "    ok ($(du -h "$TMP" | cut -f1))"

healthy() {
  for _ in $(seq 1 45); do
    curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

echo "==> Stopping the store"
systemctl stop "$APP_NAME.service"
STAMP="$(date +%Y%m%d-%H%M%S)"
KEEP="$DATA/store.before-restore-$STAMP.db"
if [ -f "$DATA/store.db" ]; then mv "$DATA/store.db" "$KEEP"; fi
rm -f "$DATA/store.db-wal" "$DATA/store.db-shm"
mv "$TMP" "$DATA/store.db"

echo "==> Starting the store on the restored database"
systemctl start "$APP_NAME.service"
if healthy; then
  echo
  echo "Restored. The store answers: $(curl -fsS "http://127.0.0.1:$PORT/healthz")"
  [ -f "$KEEP" ] && echo "The previous database was kept as: $KEEP (delete it when you are happy)"
  exit 0
fi

echo "The store did not start on the restored database - putting the previous one back" >&2
journalctl -u "$APP_NAME.service" -n 25 --no-pager >&2 || true
systemctl stop "$APP_NAME.service" || true
rm -f "$DATA/store.db" "$DATA/store.db-wal" "$DATA/store.db-shm"
if [ -f "$KEEP" ]; then mv "$KEEP" "$DATA/store.db"; fi
systemctl start "$APP_NAME.service" || true
die "restore failed and was rolled back; the log above shows why"
