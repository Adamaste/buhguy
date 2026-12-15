#!/bin/bash
set -euo pipefail
umask 077
cd /var/backups/receipt-collector/postgres
exec 8>.lock
flock -n 8
# Rotate only managed copies already acknowledged by off-host restore.
shopt -s nullglob
copies=(finance-*.dump)
(( ${#copies[@]} <= 2 ))
if (( ${#copies[@]} == 2 )); then
  oldest=${copies[0]}
  [[ $oldest =~ ^finance-[0-9]{8}T[0-9]{6}Z\.dump$ ]]
  test -s "$oldest.offhost"
  test "$(sha256sum "$oldest")" = "$(cat "$oldest.offhost")"
  test -s "${copies[1]}.offhost"
  test "$(sha256sum "${copies[1]}")" = "$(cat "${copies[1]}.offhost")"
  rotate=yes
fi
free=$(df -B1 --output=avail . | tail -1)
(( free > 1879048192 ))
ulimit -f 262144
tmp=$(mktemp .pending.XXXXXXXX)
trap 'rm -f -- "$tmp"' EXIT
out=finance-$(date -u +%Y%m%dT%H%M%SZ).dump
pg_dump -w -h /var/run/postgresql -U postgres -Fc -O -x -d finance_receipt_collector > "$tmp"
test -s "$tmp"
pg_restore -l "$tmp" | grep 'TABLE DATA public receipts ' >/dev/null
pg_restore -f /dev/null "$tmp"
ln "$tmp" "$out"
sha256sum "$out" > "$out.sha256"
sha256sum --status -c "$out.sha256"
if [[ ${rotate:-no} = yes ]]; then
  rm -- "$oldest" "$oldest.sha256" "$oldest.offhost"
fi
touch /run/buhguy-backup/verified
