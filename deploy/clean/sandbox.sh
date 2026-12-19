#!/bin/bash
set -Eeuo pipefail
trap 'echo FAILED_STAGE_$LINENO >&2' ERR
umask 077
export PGHOST=${TRIAL_DIR:-/sandbox} PGUSER=postgres PGDATABASE=finance_receipt_collector KIT=/kit
cd "$PGHOST"
mkdir payload
tar -xf - -C payload
(cd payload; sha256sum --status -c SHA256SUMS)
mkdir state db
tar -xzf payload/state.tgz -C state
tar -xzf payload/database.tgz -C db
test -s state/etc/caddy/Caddyfile
test -s state/etc/finance-receipt-collector/receipt-collector.env
test -s state/etc/ssh/ssh_host_ed25519_key
test "$(find state/home/fnslogin -name 'Local State'|wc -l)" -ge 2
test "$(find state -name session.json -size +0c|wc -l)" -gt 0
initdb -D new -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D new -l $PGHOST/pg.log -o "-c listen_addresses='' -k $PGHOST" -w start >/dev/null
createdb "$PGDATABASE"
test "$(psql -XAtq -c 'show server_version_num')" = "${EXPECTED_PG:-$(cat db/version)}"
bash /kit/load.sh "$PGHOST/db"
pg_dump -Fc -O -x "$PGDATABASE" > round.dump
createdb second
pg_restore -e -O -x -d second round.dump
test "$(psql -XAtq -d second -c 'select count(*),count(distinct fns_id),(select count(*) from receipt_items),(select count(*) from bank_device_credentials where enabled and revoked_at is null) from receipts')" = "$(cat db/counts)"
createdb full_trial
pg_restore --exit-on-error --no-owner --no-acl -d full_trial < round.dump
psql -XAtq -v ON_ERROR_STOP=1 -d full_trial -c 'select count(*) from receipts; select count(*) from ledger_entries; select count(*) from certification_facts;' >/dev/null
bash /kit/test-rotation.sh
echo ROUNDTRIP_OK
