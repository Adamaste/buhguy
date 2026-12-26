#!/usr/bin/env bash
# Disposable GitHub-hosted runner only. Never run on a user's machine or VPS.
set -euo pipefail
[[ ${CI:-} = true && ${GITHUB_ACTIONS:-} = true && ${RUNNER_ENVIRONMENT:-} = github-hosted ]]
[[ ${CANDIDATE_SHA:-} =~ ^[a-f0-9]{40}$ ]]
test ! -e /opt/accountant
test ! -e /etc/buhguy
test ! -e /etc/systemd/system/buhguy-receipts-read.service
if ! command -v pg_lsclusters >/dev/null || ! command -v caddy >/dev/null; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql caddy
fi
sudo systemctl start postgresql
test "$(pg_lsclusters --no-header | awk '$3==5432 && $4=="online" { n++ } END { print n+0 }')" = 1
if sudo -u postgres psql -XAt -d postgres -c "SELECT 1 FROM pg_database WHERE datname='finance_receipt_collector'" | grep -q 1; then
  echo 'Refusing pre-existing DB on test runner' >&2; exit 1
fi
sudo -u postgres createdb finance_receipt_collector
sudo useradd --system --no-create-home --user-group --shell /usr/sbin/nologin buhguy_receipts_ro
if [ ! -e /usr/bin/node ]; then sudo ln -s "$(command -v node)" /usr/bin/node; fi
sudo install -d -m 755 "/opt/accountant/releases/$CANDIDATE_SHA"
sudo tar -xzf "$RUNNER_TEMP/receipts-runtime-$CANDIDATE_SHA.tar.gz" -C "/opt/accountant/releases/$CANDIDATE_SHA"
manifest=$(sudo sha256sum "/opt/accountant/releases/$CANDIDATE_SHA/release-manifest.json" | cut -d' ' -f1)
sudo -u buhguy_receipts_ro /usr/bin/node "/opt/accountant/releases/$CANDIDATE_SHA/deploy/runtime-release.mjs" verify --release-dir "/opt/accountant/releases/$CANDIDATE_SHA" --sha "$CANDIDATE_SHA" --manifest-sha256 "$manifest"
sudo ln -s "releases/$CANDIDATE_SHA" /opt/accountant/receipts-read-current
sudo -u postgres env PGHOST=/var/run/postgresql PGDATABASE=finance_receipt_collector PGUSER=postgres /usr/bin/node --input-type=module -e \
  "import {createPool,migrate} from 'file:///opt/accountant/releases/$CANDIDATE_SHA/src/database.js'; const p=createPool(); await migrate(p); await p.end();"
sed '/CREATE OR REPLACE VIEW chatgpt_accounting.receipt_fiscal_facts/,$d' db/analytics/010_chatgpt_accounting_semantic_layer.sql > /tmp/ci-receipts-views.sql
chmod 644 /tmp/ci-receipts-views.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -f /tmp/ci-receipts-views.sql >/dev/null
sudo install -m 644 deploy/inplace/receipts-read-role.sql /tmp/ci-receipts-role.sql
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -f /tmp/ci-receipts-role.sql >/dev/null
sudo -u postgres psql -v ON_ERROR_STOP=1 -d finance_receipt_collector -c \
  "INSERT INTO receipts(fns_id,seller,total_sum,currency) VALUES('ci-synthetic-receipt','SYNTHETIC',12.34,'RUB'); INSERT INTO receipt_items(receipt_id,position,name,quantity,price,item_sum) SELECT id,0,'SYNTHETIC ITEM',1,12.34,12.34 FROM receipts WHERE fns_id='ci-synthetic-receipt'" >/dev/null
sudo install -d -m 700 /etc/buhguy
printf 'a%.0s' {1..64} | sudo tee /etc/buhguy/receipts-api.token >/dev/null
sudo chown root:root /etc/buhguy/receipts-api.token
sudo chmod 0400 /etc/buhguy/receipts-api.token
sudo install -m 644 deploy/inplace/buhguy-receipts-read.service /etc/systemd/system/buhguy-receipts-read.service
sudo systemctl daemon-reload
stubpid=''; caddypid=''
cleanup() {
  sudo systemctl stop buhguy-receipts-read.service || true
  if [ -n "$caddypid" ]; then kill "$caddypid" 2>/dev/null || true; fi
  if [ -n "$stubpid" ]; then kill "$stubpid" 2>/dev/null || true; fi
}
trap cleanup EXIT
sudo systemctl start buhguy-receipts-read.service
systemctl is-active --quiet buhguy-receipts-read.service
ready=0
for attempt in {1..20}; do
  if curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:8788/api/v1/receipts 2>/dev/null | grep -q '^401$'; then ready=1; break; fi
  systemctl is-active --quiet buhguy-receipts-read.service || break
  sleep 1
done
if [ "$ready" != 1 ]; then sudo journalctl -u buhguy-receipts-read.service -n 25 --no-pager; exit 1; fi
node --input-type=module -e "import http from 'node:http'; http.createServer((q,s)=>{s.writeHead(200,{'content-type':'text/plain'});s.end(q.url==='/healthz'?'BANK_STUB_HEALTH':'BANK_STUB_ROUTE');}).listen(8787,'127.0.0.1')" >"$RUNNER_TEMP/receipts-bank-stub.log" 2>&1 & stubpid=$!
cat > "$RUNNER_TEMP/receipts-Caddyfile" <<'EOF'
{
    admin off
    auto_https disable_redirects
}
localhost:18888 {
    tls internal
    log {
        output file /tmp/ci-receipts-access.log
    }
    @health path /healthz
    handle @health {
        reverse_proxy 127.0.0.1:8787
    }
    @events path /api/v1/bank/events
    handle @events {
        reverse_proxy 127.0.0.1:8787
    }
    @receipts_read path /api/v1/receipts /api/v1/receipts/*
    skip_log @receipts_read
    handle @receipts_read {
        reverse_proxy 127.0.0.1:8788
    }
}
EOF
caddy adapt --config "$RUNNER_TEMP/receipts-Caddyfile" --adapter caddyfile >/dev/null
export XDG_DATA_HOME="$RUNNER_TEMP/receipts-caddy-data" XDG_CONFIG_HOME="$RUNNER_TEMP/receipts-caddy-config"
caddy run --config "$RUNNER_TEMP/receipts-Caddyfile" --adapter caddyfile >"$RUNNER_TEMP/receipts-caddy.log" 2>&1 & caddypid=$!
rootcert="$XDG_DATA_HOME/caddy/pki/authorities/local/root.crt"
ready=0
for attempt in {1..20}; do
  if test -s "$rootcert" && curl --noproxy '*' --cacert "$rootcert" -fsS https://localhost:18888/healthz 2>/dev/null | grep -q '^BANK_STUB_HEALTH$'; then ready=1; break; fi
  sleep 1
done
if [ "$ready" != 1 ]; then
  echo 'CADDY_SYNTHETIC_HTTPS_NOT_READY' >&2
  if [ -f "$RUNNER_TEMP/receipts-caddy.log" ]; then tail -n 40 "$RUNNER_TEMP/receipts-caddy.log" >&2; fi
  if [ -d "$XDG_DATA_HOME" ]; then find "$XDG_DATA_HOME" -maxdepth 6 -type f -name '*.crt' -print >&2; fi
  exit 1
fi
test "$(curl --noproxy '*' --cacert "$rootcert" -fsS -X POST https://localhost:18888/api/v1/bank/events)" = BANK_STUB_ROUTE
test "$(curl --noproxy '*' --cacert "$rootcert" -sS -o /dev/null -w '%{http_code}' https://localhost:18888/api/v1/receipts)" = 401
token=$(printf 'a%.0s' {1..64})
curl --noproxy '*' --cacert "$rootcert" -fsS -H "Authorization: Bearer $token" https://localhost:18888/api/v1/receipts | node -e "let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const v=JSON.parse(s);if(v.receipts.length!==1||v.receipts[0].fns_id!=='ci-synthetic-receipt'||v.receipts[0].total_sum!=='12.34')process.exit(1)})"
curl --noproxy '*' --cacert "$rootcert" -fsS -H "Authorization: Bearer $token" https://localhost:18888/api/v1/receipts/1/items | node -e "let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const v=JSON.parse(s);if(v.items.length!==1||v.items[0].name!=='SYNTHETIC ITEM')process.exit(1)})"
test -s /tmp/ci-receipts-access.log
grep -q '/api/v1/bank/events' /tmp/ci-receipts-access.log
if grep -q '/api/v1/receipts' /tmp/ci-receipts-access.log || grep -q "$token" /tmp/ci-receipts-access.log; then
  echo 'RECEIPT_REQUEST_OR_CREDENTIAL_LOGGED' >&2; exit 1
fi
if sudo -u buhguy_receipts_ro psql -h /var/run/postgresql -U buhguy_receipts_ro -d finance_receipt_collector -c "INSERT INTO receipts(fns_id) VALUES('forbidden')" >/dev/null 2>&1; then exit 1; fi
sudo systemctl stop buhguy-receipts-read.service
test "$(curl --noproxy '*' --cacert "$rootcert" -fsS https://localhost:18888/healthz)" = BANK_STUB_HEALTH
test "$(curl --noproxy '*' --cacert "$rootcert" -fsS -X POST https://localhost:18888/api/v1/bank/events)" = BANK_STUB_ROUTE
echo RECEIPTS_SYSTEMD_ROUTING_ROLLBACK_PASS
