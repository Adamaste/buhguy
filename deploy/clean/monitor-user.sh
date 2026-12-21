#!/bin/bash
# Fresh install only. A dynamic UID cannot reliably query systemd on this VPS.
set -euo pipefail
name=buhguy-health
test ! -L /var/lib/buhguy-monitor
if ! getent passwd "$name" >/dev/null; then
  test ! -e /var/lib/buhguy-monitor
  ! getent group "$name" >/dev/null || exit 1
  useradd --system --user-group --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin "$name"
fi
# A retry must not silently adopt a login account, a privileged user or a
# shared group. Only accept the local locked account created by this recipe.
entry=$(getent -s files passwd "$name")
test "$entry" = "$(getent passwd "$name")"
IFS=: read -r user _ uid gid _ home shell <<<"$entry"
test "$user" = "$name"
test "$home" = /nonexistent
test "$shell" = /usr/sbin/nologin
(( uid > 0 && uid < 1000 && gid > 0 && gid < 1000 ))
test "$(id -G "$name")" = "$gid"
test "$(getent -s files group "$name")" = "$name:x:$gid:"
test "$(LC_ALL=C passwd -S "$name" | awk '{print $2}')" = L
test "$(awk -F: -v u="$uid" -v g="$gid" '$3==u || $4==g {print $1}' /etc/passwd)" = "$name"
if [[ -e /var/lib/buhguy-monitor ]]; then
  test -d /var/lib/buhguy-monitor
  test "$(stat -c '%u:%g:%a' /var/lib/buhguy-monitor)" = "$uid:$gid:700"
fi
