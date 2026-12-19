#!/bin/bash
set -euo pipefail
# Refuse to race refresh, interactive login or runtime changes.
cd /
stable(){
  [[ $(systemctl show receipt-collector-sync.service -p ActiveState --value) =~ ^(inactive|failed)$ ]] || return 1
  [[ $(systemctl show fns-auth-browser.service -p ActiveState --value) =~ ^(inactive|failed)$ ]] || return 1
  ! pgrep -u receiptcollector -f 'receipt-collector.js|onboard' >/dev/null || return 1
  ! pgrep -u fnslogin -f 'chrome|chromium' >/dev/null || return 1
  find "${paths[@]}" -type f -printf '%p %i %s %T@ %C@\0' | LC_ALL=C sort -z | sha256sum
}
test "$(findmnt -no FSTYPE /run)" = tmpfs
test "$(df --output=avail -B1 /run | tail -1)" -gt 268435456
mapfile -t paths < "$work/roots"
before=$(stable)
mkdir "$work/export"
chown postgres "$work/export"
runuser -u postgres -- env KIT="$work" PGDATABASE="$db" bash "$work/export.sh" "$work/export" > "$work/database.tgz"
tar --exclude='*/Cache' --exclude='*/Code Cache' --exclude='*/GPUCache' --exclude='*/optimization_guide_model_store' --exclude='*.bak*' --exclude='*.log' -czf "$work/state.tgz" -- "${paths[@]}"
after=$(stable)
test "$before" = "$after"
parts=(database.tgz state.tgz)
if [[ -f $work/bootstrap ]]; then parts+=(bootstrap); fi
tar -C "$work" -cf - "${parts[@]}" >&3
