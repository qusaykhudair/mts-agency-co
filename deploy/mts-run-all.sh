#!/usr/bin/env bash
#
# First-time deployment in one go. Started as a systemd unit, so a dropped SSH connection cannot interrupt it:
#   1. server setup (mts-server-setup.sh)
#   2. restore of the uploaded database snapshot (restore-db.sh)
#
set -uo pipefail
cd /tmp || exit 1

# A separately started setup must finish first (two at once would fight over apt).
while systemctl is-active --quiet mts-setup 2>/dev/null; do
  echo "waiting for the earlier setup (mts-setup) to finish..."
  sleep 5
done

echo "=== 1/2 server setup ==="
bash /tmp/mts-server-setup.sh
code=$?
if [ "$code" -ne 0 ]; then
  echo
  echo "SETUP STOPPED (exit code $code) - read the messages above. Nothing was restored."
  exit "$code"
fi

echo
echo "=== 2/2 restoring the database ==="
snap="$(find /tmp -maxdepth 1 -name 'store-*.db.gz' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)"
if [ -z "$snap" ]; then
  echo "No store-*.db.gz found in /tmp - skipping the restore."
else
  bash /tmp/restore-db.sh "$snap"
  code=$?
  if [ "$code" -ne 0 ]; then
    echo "RESTORE FAILED (exit code $code) - see above."
    exit "$code"
  fi
fi

echo
echo "ALL DONE"
