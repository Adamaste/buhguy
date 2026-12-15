#!/bin/bash
set -euo pipefail
umask 077
cd "$1"
test ! -t 1
export PGOPTIONS='-c default_transaction_read_only=on -c timezone=UTC -c enable_indexscan=off -c enable_indexonlyscan=off -c enable_bitmapscan=off'
sql(){ psql -XAtq -v ON_ERROR_STOP=1 "$PGDATABASE" "$@"; }
# All writers must already have drained. Hold one snapshot across all dump streams.
coproc HOLD { sql; }
echo 'BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT pg_export_snapshot();' >&"${HOLD[1]}"
read -r snap <&"${HOLD[0]}"
[[ $snap =~ ^[0-9A-Fa-f-]+$ ]]
args=()
for t in $(cat "${TABLES:-$KIT/tables}"); do
  [[ $t =~ ^[a-z_]+$ ]]
  args+=(-t "public.$t")
done
test "${#args[@]}" = 48
dump(){ pg_dump -w --snapshot="$snap" -n public -O -x "$@" "$PGDATABASE"; }
dump --section=pre-data > pre.sql
dump --data-only "${args[@]}" > data.sql
dump --section=post-data > post.sql
sql -f "$KIT/runtime.sql" > grants.sql
sql -f "$KIT/roles.sql" > roles.sql
test "$(wc -l < roles.sql)" = 2 || { echo role-policy >&2; exit 1; }
sql -c "select count(*),count(distinct fns_id),(select count(*) from receipt_items),(select count(*) from bank_device_credentials where enabled and revoked_at is null) from receipts" > counts
sql -c 'show server_version_num' > version
for t in receipts receipt_items receipt_raw receipt_source_observations bank_device_credentials bank_sources; do
  sql -c "COPY (SELECT row_to_json(r)::text FROM public.$t r ORDER BY row_to_json(r)::text COLLATE \"C\") TO STDOUT" | sha256sum >> rows
done
echo 'COMMIT;' >&"${HOLD[1]}"
tar czf - pre.sql data.sql post.sql roles.sql grants.sql counts version rows
