#!/bin/bash
# Non-root regression tests. No real mount, user management, service or DB access.
set -euo pipefail
kit=$PWD/deploy/clean
trial=$(mktemp -d)
trap 'rm -rf -- "$trial"' EXIT
cd "$trial"
export work=$trial
printf 'operation=capture\ndb=fixture\n' > params
touch tables runtime.sql export.sh roles.sql
printf '%s\n' "${trial#/}/fixture" > roots
mkdir fixture
unit=$kit/buhguy-monitor.service
grep -qx 'User=buhguy-health' "$unit"
grep -qx 'Group=buhguy-health' "$unit"
grep -qx 'NoNewPrivileges=yes' "$unit"
grep -qx 'CapabilityBoundingSet=' "$unit"
grep -qx 'ProtectSystem=strict' "$unit"
grep -qx 'MemoryMax=64M' "$unit"
grep -Fq 'unshare --mount --propagation private -- bash "$work/capture.sh"' "$kit/host.sh"
# Test the fresh install and retry paths against an isolated account database.
(
  export account=buhguy-health
  useradd() { touch "$work/created"; }
  getent() {
    test -e "$work/created" || return 2
    case "$*" in
      *passwd*) echo "$account:x:${user_id:-991}:991::/nonexistent:${shell_override:-/usr/sbin/nologin}" ;;
      *group*) echo "$account:x:991:" ;;
      *) return 2 ;;
    esac
  }
  id() { echo "${groups_override:-991}"; }
  passwd() { echo "$account ${lock_status:-L}"; }
  awk() { if [[ $* = */etc/passwd ]]; then echo "$account"; else command awk "$@"; fi; }
  export -f getent id passwd useradd awk
  sed "s|/var/lib/buhguy-monitor|$work/state|g" "$kit/monitor-user.sh" >guard.sh
  bash guard.sh
  test -e created
  bash guard.sh
  for bad in user_id=0 shell_override=/bin/bash 'groups_override=991 4' lock_status=P; do
    if env "$bad" bash guard.sh; then exit 1; fi
  done
  ln -s "$work" state
  if bash guard.sh; then exit 1; fi
)
echo MONITOR_ACCOUNT_GUARD_OK
# Substitute system queries with fixed results. The actual script must fail
# before accessing PostgreSQL whenever the scratch space cannot be trusted.
readlink() { if [[ $1 = /proc/1/ns/mnt ]]; then echo 1; else echo "$ns"; fi; }
findmnt() { if [[ $* = *--mountpoint* ]]; then echo "$type"; else echo tmpfs; fi; }
awk() { echo "$ram"; }
mount() {
  test "$*" = "-t tmpfs -o size=320M,mode=0711,nosuid,nodev,noexec,noswap tmpfs $work/capture" || return 2
  touch "$work/mount.called"
  test "$mount_ok" = yes
}
df() { test "$*" = "--output=avail -B1 $work/capture" || return 2; echo "$available_bytes"; }
systemctl() { echo "${service_state:-inactive}"; return "${service_code:-0}"; }
pgrep() { return "${match_code:-1}"; }
chown() { test "$*" = "postgres $work/capture/export"; }
runuser() { touch "$work/export.called"; test "$TMPDIR" = "$work/capture"; echo synthetic; }
export -f readlink findmnt awk mount df systemctl pgrep chown runuser
export ns=2 ram=524288 type=tmpfs mount_ok=yes available_bytes=335544320
# Use a fresh bash process so errexit stays enabled in the tested command.
reject(){
  if bash "$kit/capture.sh" 3>attempt.tar 2>error; then exit 1; fi
  test ! -f export.called
  test ! -s attempt.tar
  if [[ -d capture ]]; then rmdir capture; fi
}
ns=1 reject
ram=524287 reject
ram=unknown reject
test ! -e mount.called
mount_ok=no reject
type=ext4 reject
available_bytes=268435456 reject
test -e mount.called
grep -qx E_NO_SPACE error
service_state=active reject
service_code=1 reject
match_code=0 reject
match_code=2 reject
# Simulate a successful stream with no real database or host files.
touch bootstrap
bash "$kit/capture.sh" 3>capture.tar
test -e export.called
test "$(tar tf capture.tar)" = $'database.tgz\nstate.tgz\nbootstrap'
test "$(tar xOf capture.tar database.tgz)" = synthetic
echo 'CAPTURE_ISOLATION_OK'
