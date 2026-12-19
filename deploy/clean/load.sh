#!/bin/bash
set -Eeuo pipefail
trap 'echo FAILED_STAGE_$LINENO >&2' ERR
cd "$1"
export PGOPTIONS='-c timezone=UTC -c log_statement=none -c log_min_error_statement=panic'
sql(){ psql -v VERBOSITY=sqlstate -XAtq -v ON_ERROR_STOP=1 -d "$PGDATABASE" "$@"; }
test "$(sql -c "select count(*) from pg_tables where schemaname='public'")" = 0
test "$(sql -c "select count(*) from pg_roles where rolname in ('receipt_collector','chatgpt_reader')")" = 0
test "$(sql -c 'show server_version_num')" -ge "$(cat version)"
test "$(sql -c 'show server_version_num')" -lt 190000
(
  echo "CREATE ROLE receipt_collector; CREATE ROLE chatgpt_reader; ALTER SCHEMA public RENAME TO unused_public;"
  cat roles.sql pre.sql data.sql post.sql grants.sql
  # assertSchemaCurrent reads only the names. The ingestion-only grant set
  # may not contain the CLI's read privilege. Never grant migration writes.
  echo 'GRANT SELECT (filename) ON public.schema_migrations TO receipt_collector;'
  echo "ALTER ROLE chatgpt_reader SET default_transaction_read_only=on; REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO receipt_collector;"
  cat "${READER:-/reader.sql}"
  echo "SELECT format('SELECT setval(%L,coalesce(max(%I),1),count(*)>0) FROM public.%I;',pg_get_serial_sequence('public.'||table_name,column_name),column_name,table_name) from information_schema.columns where table_schema='public' and pg_get_serial_sequence('public.'||table_name,column_name) is not null"
  echo '\gexec'
) | sql -1 -f - >/dev/null
test "$(sql -c "select count(*),count(distinct fns_id),(select count(*) from receipt_items),(select count(*) from bank_device_credentials where enabled and revoked_at is null) from receipts")" = "$(cat counts)"
tables=(receipts receipt_items receipt_raw receipt_source_observations bank_device_credentials bank_sources)
if [[ ${CLEAN_ONLY:-0} = 1 ]]; then
  test "$(cat counts)" = '0|0|0|2'
  tables=(bank_device_credentials bank_sources)
  for t in receipts receipt_items receipt_raw receipt_source_observations fns_source_receipt_refs fns_source_sync_state sync_state; do
    test "$(sql -c "select count(*) from $t")" = 0
  done
fi
for t in "${tables[@]}"; do
  sql -c "COPY (SELECT row_to_json(r)::text FROM public.$t r ORDER BY row_to_json(r)::text COLLATE \"C\") TO STDOUT" | sha256sum >> restored
done
cmp -s rows restored
for t in bank_transactions bank_event_observations ledger_entries business_events bank_receipt_matches certification_facts receipt_fiscal_facts; do
  test "$(sql -c "select count(*) from $t")" = 0
done
test "$(sql -c 'select count(*) from pg_index where not indisvalid')" = 0
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='chatgpt_accounting' and c.relkind='v' and has_table_privilege('chatgpt_reader',c.oid,'SELECT') and not has_table_privilege('chatgpt_reader',c.oid,'INSERT,DELETE,UPDATE')")" = 30
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and has_table_privilege('chatgpt_reader',c.oid,'SELECT,INSERT,DELETE,UPDATE')")" = 0
sql -c 'SET ROLE chatgpt_reader; SELECT count(*) FROM chatgpt_accounting.receipts;' >/dev/null
sql -c 'SET ROLE receipt_collector; SELECT filename FROM public.schema_migrations;' >/dev/null
test "$(sql -c "SET ROLE receipt_collector; SELECT has_table_privilege('bank_event_observations','INSERT'),has_table_privilege('bank_transactions','INSERT'),has_column_privilege('bank_device_credentials','last_used_at','UPDATE');")" = 't|t|t'
echo RESTORE_OK
