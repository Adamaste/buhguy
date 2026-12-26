#!/usr/bin/env bash
# This script changes root-owned services and is ONLY for a fresh GitHub-hosted
# disposable runner. It must never be invoked on a user's machine or VPS.
set -euo pipefail
[[ ${CI:-} = true && ${GITHUB_ACTIONS:-} = true && ${RUNNER_ENVIRONMENT:-} = github-hosted ]]
[[ ${CANDIDATE_SHA:-} =~ ^[a-f0-9]{40}$ && ${BASE_SHA:-} =~ ^[a-f0-9]{40}$ && ${INSTALLED_SHA:-} =~ ^[a-f0-9]{40}$ && ${INSTALLED_MANIFEST_SHA:-} =~ ^[a-f0-9]{64}$ ]]
test ! -e /opt/accountant
test ! -e /etc/buhguy
test ! -e /etc/systemd/system/buhguy-bank-quarantine.service
test ! -e /etc/systemd/system/buhguy-http-maintenance.service
if ! command -v pg_lsclusters >/dev/null; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql
fi
sudo systemctl start postgresql
test "$(pg_lsclusters --no-header | awk '$3==5432 && $4=="online" { n++ } END { print n+0 }')" = 1
if sudo -u postgres psql -XAt -d postgres -c "SELECT 1 FROM pg_database WHERE datname='finance_receipt_collector'" | grep -q 1; then
  echo 'Refusing pre-existing DB on test runner' >&2; exit 1
fi
sudo -u postgres createdb finance_receipt_collector
sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin buhguy_quarantine
sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin receiptcollector
if [ ! -e /usr/bin/node ]; then sudo ln -s "$(command -v node)" /usr/bin/node; fi
sudo install -d -m 755 "/opt/accountant/releases/$CANDIDATE_SHA" "/opt/accountant/releases/$BASE_SHA" "/opt/accountant/releases/$INSTALLED_SHA" /etc/buhguy
for sha in "$CANDIDATE_SHA" "$BASE_SHA" "$INSTALLED_SHA"; do
  sudo tar -xzf "$RUNNER_TEMP/runtime-$sha.tar.gz" -C "/opt/accountant/releases/$sha"
  manifest=$(sudo sha256sum "/opt/accountant/releases/$sha/release-manifest.json" | cut -d' ' -f1)
  sudo -u receiptcollector /usr/bin/node "/opt/accountant/releases/$sha/deploy/runtime-release.mjs" verify --release-dir "/opt/accountant/releases/$sha" --sha "$sha" --manifest-sha256 "$manifest"
  if [ "$sha" = "$INSTALLED_SHA" ]; then test "$manifest" = "$INSTALLED_MANIFEST_SHA"; fi
done
sudo ln -s "releases/$CANDIDATE_SHA" /opt/accountant/bank-quarantine-current
sudo ln -s "$BASE_SHA" /opt/accountant/releases/current
sudo -u postgres env PGHOST=/var/run/postgresql PGDATABASE=finance_receipt_collector PGUSER=postgres /usr/bin/node --input-type=module -e \
  "import {createPool,migrate} from 'file:///opt/accountant/releases/$CANDIDATE_SHA/src/database.js'; const p=createPool(); await migrate(p); await p.end();"
sudo install -m 644 deploy/inplace/quarantine-schema.sql /tmp/ci-quarantine-schema.sql
sudo install -m 644 deploy/inplace/quarantine-role.sql /tmp/ci-quarantine-role.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -f /tmp/ci-quarantine-schema.sql >/dev/null
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -f /tmp/ci-quarantine-role.sql >/dev/null
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -c \
  "INSERT INTO bank_sources(source_key,source_type,display_name) VALUES('ci-synthetic','ANDROID_NOTIFICATION','synthetic'); INSERT INTO bank_device_credentials(credential_key,bank_source_id,display_name,secret_hash) SELECT 'synthetic-key',id,'synthetic',encode(sha256(convert_to(repeat('a',43),'utf8')),'hex') FROM bank_sources WHERE source_key='ci-synthetic';" >/dev/null
sudo install -m 644 deploy/inplace/buhguy-bank-quarantine.service /etc/systemd/system/buhguy-bank-quarantine.service
git show "$BASE_SHA:deploy/inplace/buhguy-http-maintenance.service" > "$RUNNER_TEMP/maintenance.service"
sudo install -m 644 "$RUNNER_TEMP/maintenance.service" /etc/systemd/system/buhguy-http-maintenance.service
sudo systemctl daemon-reload
trap 'sudo systemctl stop buhguy-bank-quarantine.service buhguy-http-maintenance.service || true' EXIT
sudo systemctl start buhguy-bank-quarantine.service
if systemctl is-active --quiet buhguy-bank-quarantine.service; then echo 'marker guard failed' >&2; exit 1; fi
sudo install -m 600 /dev/null /etc/buhguy/maintenance.lock
sudo systemctl start buhguy-bank-quarantine.service
if ! systemctl is-active --quiet buhguy-bank-quarantine.service; then sudo journalctl -u buhguy-bank-quarantine.service -n 30 --no-pager; exit 1; fi
ready=0
for attempt in {1..20}; do
  if curl --noproxy '*' -fsS http://127.0.0.1:8787/healthz >/dev/null; then ready=1; break; fi
  sleep 1
done
test "$ready" = 1
echo CI_QUARANTINE_HEALTH_READY
token="bg1.synthetic-key.$(printf 'a%.0s' {1..43})"
body='{"sourceKey":"ci-synthetic","sourceEventId":"ci-event","observedAt":"unknown","eventTime":null,"payload":{"text":"synthetic"}}'
code=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data "$body" http://127.0.0.1:8787/api/v1/bank/events)
test "$code" = 201
test "$(sudo -u postgres psql -XAt -d finance_receipt_collector -c 'SELECT count(*) FROM buhguy_quarantine.inbox')" = 1
echo CI_QUARANTINE_PERSISTED
sudo systemctl stop buhguy-bank-quarantine.service
sudo systemctl start buhguy-http-maintenance.service
systemctl is-active --quiet buhguy-http-maintenance.service
ready=0
for attempt in {1..20}; do
  if curl --noproxy '*' -fsS http://127.0.0.1:8787/healthz >/dev/null; then ready=1; break; fi
  sleep 1
done
test "$ready" = 1
code=$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' -X POST -d 'synthetic' http://127.0.0.1:8787/api/v1/bank/events)
test "$code" = 503
test "$(sudo -u postgres psql -XAt -d finance_receipt_collector -c 'SELECT count(*) FROM buhguy_quarantine.inbox')" = 1
test "$(sudo -u postgres psql -XAt -d finance_receipt_collector -c 'SELECT count(*) FROM ledger_entries')" = 0
echo DISPOSABLE_SYSTEMD_START_STOP_ROLLBACK_PASS
# Restore the exact installed release pointer without starting its old combined
# bank process. Accepted inbox rows remain intact; the existing bank unit stays off.
sudo systemctl stop buhguy-http-maintenance.service
sudo ln -sfn "$INSTALLED_SHA" /opt/accountant/releases/current
test "$(readlink -f /opt/accountant/releases/current)" = "/opt/accountant/releases/$INSTALLED_SHA"
sudo -u receiptcollector /usr/bin/node "/opt/accountant/releases/current/deploy/runtime-release.mjs" verify --release-dir /opt/accountant/releases/current --sha "$INSTALLED_SHA" --manifest-sha256 "$INSTALLED_MANIFEST_SHA"
test "$(sudo -u postgres psql -XAt -d finance_receipt_collector -c 'SELECT count(*) FROM buhguy_quarantine.inbox')" = 1
test "$(sudo -u postgres psql -XAt -d finance_receipt_collector -c 'SELECT count(*) FROM ledger_entries')" = 0
test -e /etc/buhguy/maintenance.lock
echo DISPOSABLE_INSTALLED_RELEASE_POINTER_ROLLBACK_PASS
