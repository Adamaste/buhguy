#!/bin/bash
set -Eeuo pipefail
umask 077
export PGHOST=/sandbox PGUSER=postgres PGDATABASE=finance_receipt_collector KIT=/repo/deploy/clean TABLES=/sandbox/tables
cd /sandbox
initdb -D source -A trust --locale=C.UTF-8 >/dev/null
pg_ctl -D source -l /sandbox/pg.log -o "-c listen_addresses='' -k /sandbox" -w start >/dev/null
psql -X -v ON_ERROR_STOP=1 -d postgres -qc "CREATE ROLE receipt_collector LOGIN PASSWORD 'synthetic-only-receipt'; CREATE ROLE chatgpt_reader LOGIN PASSWORD 'synthetic-only-reader';"
createdb "$PGDATABASE"
psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -qc 'CREATE TABLE schema_migrations(filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())'
for file in /repo/db/migrations/*.sql; do
  psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -1 -f "$file" >/dev/null
  psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -qc "INSERT INTO schema_migrations(filename) VALUES ('$(basename "$file")')"
done
for file in /repo/db/analytics/008_analytics_v1.sql /repo/db/analytics/009_purchase_details_v1.sql; do psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -f "$file" >/dev/null; done
psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -f /repo/scripts/apply-bank-ingestion-grants.sql >/dev/null
psql -X -v ON_ERROR_STOP=1 -d "$PGDATABASE" -qc "INSERT INTO bank_sources(source_key,source_type,display_name) VALUES ('test-source-a','ANDROID_NOTIFICATION','Test A'),('test-source-b','ANDROID_NOTIFICATION','Test B'); INSERT INTO bank_device_credentials(credential_key,bank_source_id,display_name,secret_hash) SELECT 'synthetic-key-'||id,id,'Synthetic device',repeat('a',64) FROM bank_sources WHERE source_key IN ('test-source-a','test-source-b');"
cat > tables
mkdir export
bash /repo/deploy/clean/export.sh /sandbox/export
