#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
. /etc/os-release
test "$ID" = ubuntu && test "$VERSION_ID" = "$osversion" || exit 1
test "$(dpkg --print-architecture)" = amd64
apt-get -o Dir::Cache::pkgcache="" -o Dir::Cache::srcpkgcache="" update -qq
apt-get -o Dir::Cache::pkgcache="" -o Dir::Cache::srcpkgcache="" install -y --no-install-recommends postgresql-18 postgresql-client-18 python3 ca-certificates curl gnupg caddy nodejs
node -e 'if (+process.versions.node.split(".")[0]<22) process.exit(1)'
if ! command -v google-chrome >/dev/null; then
  curl -fsS https://dl.google.com/linux/linux_signing_key.pub -o "$work/google.asc"
  gpg --show-keys --with-colons "$work/google.asc" | grep -F ':EB4C1BFD4F042F6DDDCCEC917721F63BD38B4796:' >/dev/null
  gpg --batch --yes --dearmor -o /usr/share/keyrings/buhguy-google.gpg "$work/google.asc"
  echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/buhguy-google.gpg] https://dl.google.com/linux/chrome/deb/ stable main' >/etc/apt/sources.list.d/buhguy-google.list
  apt-get -o Dir::Cache::pkgcache="" -o Dir::Cache::srcpkgcache="" update -qq
  apt-get -o Dir::Cache::pkgcache="" -o Dir::Cache::srcpkgcache="" install -y --no-install-recommends google-chrome-stable
fi
id receiptcollector >/dev/null 2>&1 || useradd --system --user-group --create-home --shell /usr/sbin/nologin receiptcollector
for u in blazesql fnslogin; do id "$u" >/dev/null 2>&1 || useradd -m -s /bin/bash "$u"; done
install -d -m755 /opt/accountant/releases /opt/accountant/receipt-collector /usr/local/lib/buhguy /usr/local/lib/buhguy-monitor /etc/systemd/journald.conf.d
install -d -o postgres -g postgres -m700 /var/backups/receipt-collector/postgres
printf '[Journal]\nSystemMaxUse=96M\nSystemKeepFree=1536M\nRuntimeMaxUse=32M\nMaxRetentionSec=7day\n' >/etc/systemd/journald.conf.d/60-buhguy.conf
systemctl restart systemd-journald
systemctl enable --now postgresql@18-main
pg_isready -q
