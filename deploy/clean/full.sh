#!/bin/bash
set -euo pipefail
export PGHOST=/sandbox PGUSER=postgres
cd /sandbox
initdb -D new -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D new -l /sandbox/pg.log -o "-c listen_addresses='' -k /sandbox" -w start >/dev/null
createdb full_trial
pg_restore --exit-on-error --no-owner --no-acl -d full_trial
psql -XAtq -v ON_ERROR_STOP=1 -d full_trial -c 'select count(*) from receipts; select count(*) from ledger_entries; select count(*) from certification_facts;' >/dev/null
echo FULL_OK
