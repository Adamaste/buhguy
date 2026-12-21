#!/bin/bash
set -euo pipefail
umask 077
source "$work/params"
test "$operation" = capture
# This child runs only inside the private mount namespace created by host.sh.
# /run itself is about 191 MiB on the 1 GiB host. Do not remount it or put
# unencrypted temporary data on disk. Keep 192 MiB of RAM outside the budget.
current_ns=$(readlink /proc/self/ns/mnt)
initial_ns=$(readlink /proc/1/ns/mnt)
test "$current_ns" != "$initial_ns"
test "$(findmnt -no FSTYPE /run)" = tmpfs
available=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
if [[ ! $available =~ ^[0-9]+$ ]] || (( available < (320+192)*1024 )); then
  echo E_NO_SPACE >&2
  exit 1
fi
scratch="$work/capture"
mkdir -m 700 "$scratch"
mount -t tmpfs -o size=320M,mode=0711,nosuid,nodev,noexec,noswap tmpfs "$scratch"
test "$(findmnt -n -o FSTYPE --mountpoint "$scratch")" = tmpfs
test "$(df --output=avail -B1 "$scratch" | tail -1)" -gt 268435456 || { echo E_NO_SPACE >&2; exit 1; }
chmod 711 "$work"
chmod 644 "$work"/{tables,runtime.sql,export.sh,roles.sql}
export TMPDIR="$scratch"
# Refuse to race refresh, interactive login or runtime changes.
cd /
idle() {
  local status=0
  pgrep -u "$1" -f "$2" >/dev/null || status=$?
  # 1 is the only result that proves no match. A failed probe is unsafe.
  test "$status" = 1
}
stable(){
  local name state
  for name in receipt-collector-sync.service fns-auth-browser.service; do
    state=$(systemctl show "$name" -p ActiveState --value) || return 1
    [[ $state =~ ^(inactive|failed)$ ]] || return 1
  done
  idle receiptcollector 'receipt-collector.js|onboard' || return 1
  idle fnslogin 'chrome|chromium' || return 1
  find "${paths[@]}" -type f -printf '%p %i %s %T@ %C@\0' | LC_ALL=C sort -z | sha256sum
}
mapfile -t paths < "$work/roots"
before=$(stable)
mkdir "$scratch/export"
chown postgres "$scratch/export"
runuser -u postgres -- env KIT="$work" TMPDIR="$scratch/export" PGDATABASE="$db" bash "$work/export.sh" "$scratch/export" > "$scratch/database.tgz"
tar --exclude='*/Cache' --exclude='*/Code Cache' --exclude='*/GPUCache' --exclude='*/optimization_guide_model_store' --exclude='*.bak*' --exclude='*.log' -czf "$scratch/state.tgz" -- "${paths[@]}"
after=$(stable)
test "$before" = "$after"
parts=(database.tgz state.tgz)
if [[ -f $work/bootstrap ]]; then touch "$scratch/bootstrap"; parts+=(bootstrap); fi
tar -C "$scratch" -cf - "${parts[@]}" >&3
