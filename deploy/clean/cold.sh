#!/bin/bash
set -euo pipefail
export KIT=/kit TABLES=/sandbox/tables PGPORT=5433 PGDATABASE=finance_receipt_collector PGHOST=/sandbox PGUSER=postgres LC_ALL=C
cd /sandbox
cat > tables
mkdir old
tar xzf /source/cluster.tar.gz -C old --strip-components=5 --no-same-owner var/lib/postgresql/18/main
test "$(cat old/PG_VERSION)" = 18
chmod 700 old
printf 'local all postgres trust\n' > hba
touch pg.conf
# Only a private unix socket in a disposable, offline, memory-backed container.
pg_ctl -D /sandbox/old -l /sandbox/source.log -o "-c config_file=/sandbox/pg.conf -c hba_file=/sandbox/hba -c listen_addresses='' -k /sandbox -p 5433 -c shared_preload_libraries='' -c archive_mode=off -c autovacuum=off" -w start >/dev/null || { echo source-start-failed; grep -oE '(FATAL|PANIC):  [A-Za-z ]+' source.log | tail; exit 1; }
mkdir minimal
bash /kit/export.sh /sandbox/minimal
