#!/bin/bash
set -euo pipefail
# No system configuration is sourced as shell code.
cd "$work/state"
for path in etc/finance-receipt-collector var/lib/finance-receipt-collector opt/accountant/receipt-collector/.receipt-collector home/fnslogin home/blazesql var/lib/caddy/.local/share/caddy etc/caddy; do
  test -d "$path"
  case "$path" in
    home/*) owner=${path#home/};;
    var/lib/caddy/*) owner=caddy;;
    etc/*) owner=root;;
    *) owner=receiptcollector;;
  esac
  while IFS= read -r -d '' f; do
    if [[ $f = etc/finance-receipt-collector/clean-start.env ]]; then continue; fi
    test ! -L "/$f"
    install -D -m600 -o "$owner" -g "$(id -gn "$owner")" "$f" "/$f"
  done < <(find "$path" -type f -print0)
  if [[ $owner != root ]]; then
    find "$path" -type d -print0 | while IFS= read -r -d '' d; do chown "$owner" "/$d"; chmod 700 "/$d"; done
  fi
done
chown caddy:caddy /var/lib/caddy/.local /var/lib/caddy/.local/share
chmod 700 /var/lib/caddy/.local /var/lib/caddy/.local/share
chmod 750 /etc/finance-receipt-collector
chgrp receiptcollector /etc/finance-receipt-collector
chgrp receiptcollector /etc/finance-receipt-collector/fns-sources.json
chmod 640 /etc/finance-receipt-collector/fns-sources.json
chgrp caddy /etc/caddy/Caddyfile
chmod 640 /etc/caddy/Caddyfile
# Keep provider console bootstrap access. Never silently replace host identity.
install -d -m700 /root/.ssh
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
while IFS= read -r key || [[ -n $key ]]; do
  grep -Fqx -- "$key" /root/.ssh/authorized_keys || printf '%s\n' "$key" >>/root/.ssh/authorized_keys
done < root/.ssh/authorized_keys
install -m600 etc/ssh/sshd_config.d/90-blazesql.conf /etc/ssh/sshd_config.d/
sshd -t
systemctl reload ssh
caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy
