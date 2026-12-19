#!/bin/bash
set -euo pipefail
export PGHOST=/sandbox PGUSER=postgres
cd /sandbox
umask 077
cat > source.dump
pg_restore --list source.dump > toc
for table in receipts receipt_items bank_device_credentials bank_transactions ledger_entries certification_facts schema_migrations; do
  test "$(grep -c " TABLE DATA public $table " toc)" = 1
done
initdb -D new -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D new -l /sandbox/pg.log -o "-c listen_addresses='' -k /sandbox" -w start >/dev/null
createdb full_trial
test "$(psql -XAtq -d full_trial -c 'show server_version_num')" = "${EXPECTED_PG:?}"
pg_restore --exit-on-error --no-owner --no-acl -d full_trial source.dump
test "$(psql -XAtq -v ON_ERROR_STOP=1 -d full_trial -c 'select count(*) from pg_index where not indisvalid')" = 0
psql -XAtq -v ON_ERROR_STOP=1 -d full_trial -c 'select count(*) from receipts; select count(*) from ledger_entries; select count(*) from certification_facts;' >/dev/null
echo FULL_OK
