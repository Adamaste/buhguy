#!/bin/bash
set -euo pipefail
test "$(readlink "$root/current")" = "$sha"
node "$root/current/deploy/runtime-release.mjs" verify --release-dir "$root/$sha" --sha "$sha" --manifest-sha256 "${manifest:-$(sha256sum "$root/current/release-manifest.json"|cut -d' ' -f1)}"
pg_isready -q
for unit in postgresql@18-main finance-bank-ingestion caddy; do systemctl is-active --quiet "$unit"; done
health
# /healthz is a liveness probe. Exercise the runtime role with the same
# systemd environment files as the ingestion service, never sourcing them.
envfiles=()
for envfile in receipt-collector matched-purchase-auto-v2 bank-only-purchase clean-start; do
  envfiles+=(-p "EnvironmentFile=/etc/finance-receipt-collector/$envfile.env")
done
systemd-run --quiet --wait --pipe --collect --uid=receiptcollector \
  -p NoNewPrivileges=yes -p ProtectHome=yes -p ProtectSystem=strict \
  -p RuntimeMaxSec=90 -p LimitCORE=0 -p IPAddressDeny=any -p IPAddressAllow=localhost \
  -p WorkingDirectory="$root/$sha" "${envfiles[@]}" \
  /usr/bin/node --input-type=module - "$devices" "$db" <<'JS' || { echo E_RUNTIME_DB >&2; exit 1; }
import {createPool,assertSchemaCurrent} from './src/database.js'
const pool=createPool({max:1,connectionTimeoutMillis:10000})
try {
  const client=await pool.connect()
  try {
    await client.query('BEGIN READ ONLY')
    await client.query("SET LOCAL statement_timeout='10s'")
    await assertSchemaCurrent(client)
    const {rows:[row]}=await client.query(`
      SELECT current_user AS role,current_database() AS db,count(*)::int AS devices
      FROM bank_device_credentials c JOIN bank_sources s ON s.id=c.bank_source_id
      WHERE c.enabled AND s.enabled AND c.revoked_at IS NULL`)
    if (row.role!=='receipt_collector' || row.db!==process.argv[3] ||
        row.devices!==Number(process.argv[2])) process.exitCode=1
    await client.query('ROLLBACK')
  } finally { client.release() }
} catch { process.exitCode=1 } finally { await pool.end() }
JS
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and has_table_privilege('chatgpt_reader',c.oid,'SELECT,INSERT,DELETE,UPDATE')")" = 0
test "$(sql -c "select count(*) from bank_device_credentials c join bank_sources s on s.id=c.bank_source_id where c.enabled and s.enabled and c.revoked_at is null and c.secret_hash ~ '^[0-9a-f]{64}$'")" = "$devices"
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='chatgpt_accounting' and c.relkind='v' and has_table_privilege('chatgpt_reader',c.oid,'SELECT') and not has_table_privilege('chatgpt_reader',c.oid,'INSERT,DELETE,UPDATE')")" = 30
test -s /etc/finance-receipt-collector/fns-sources.json
test -n "$(find /var/lib/finance-receipt-collector -name session.json -type f -size +0c -print -quit)"
caddy validate --config /etc/caddy/Caddyfile >/dev/null
for unit in receipt-collector-sync.service receipt-collector-pg-backup.service buhguy-monitor.service; do test "$(systemctl show "$unit" -p LoadState --value)" = loaded; done
space
start=$(sed -n 's/^BANK_EVENT_START_AT=//p' /etc/finance-receipt-collector/clean-start.env)
[[ $start =~ ^[0-9TZ:.-]+$ ]]
test "$(sql -c "select count(*) from bank_event_observations where event_time is null or event_time < '$start'::timestamptz")" = 0
test "$(sql -c "select count(*) from ledger_entries where event_at < '$start'::timestamptz")" = 0
if [[ ${verify_phase:-operational} = bootstrap ]]; then
  # Only the first installation must be empty. A later DEPLOY preserves new rows.
  if [[ $operation == rebuild && ! -f $state/bootstrap-complete ]]; then
    for table in bank_event_observations bank_transactions ledger_entries; do test "$(sql -c "select count(*) from $table")" = 0; done
  fi
  echo 'BOOTSTRAP_VERIFY_OK NEEDS_EXTERNAL_VALIDATION' >&3
  return
fi
for unit in receipt-collector-sync.timer receipt-collector-pg-backup.timer buhguy-monitor.timer; do systemctl is-active --quiet "$unit"; done
curl -fsS --max-time 10 "https://$domain/healthz" | grep -Eq '"status" *: *"ok"'
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and has_table_privilege('chatgpt_reader',c.oid,'SELECT,INSERT,DELETE,UPDATE')")" = 0
test "$(systemctl show receipt-collector-sync -p Result --value)" = success
test -n "$(systemctl show receipt-collector-sync -p ExecMainExitTimestamp --value)"
test "$(sql -c "select count(*) from bank_device_credentials c join bank_sources s on s.id=c.bank_source_id where c.enabled and s.enabled and c.revoked_at is null and c.secret_hash ~ '^[0-9a-f]{64}$'")" = "$devices"
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='chatgpt_accounting' and c.relkind='v' and has_table_privilege('chatgpt_reader',c.oid,'SELECT') and not has_table_privilege('chatgpt_reader',c.oid,'INSERT,DELETE,UPDATE')")" = 30
test "$(sql -c "select count(*) from receipts")" -ge "$minreceipts"
test "$(sql -c "select count(*) from receipt_items")" -ge "$minitems"
test -n "$(find /run/buhguy-backup/verified -mmin -1560 -print)"
(
  cd /var/backups/receipt-collector/postgres
  shopt -s nullglob
  dumps=(finance-*.dump)
  (( ${#dumps[@]} > 0 ))
  latest=${dumps[-1]}
  [[ $latest =~ ^finance-[0-9]{8}T[0-9]{6}Z\.dump$ && -f $latest && ! -L $latest ]]
  test -n "$(find "$latest" -type f -mmin -1560 -print)"
  [[ -f $latest.offhost && ! -L $latest.offhost ]]
  test "$(sha256sum "$latest")" = "$(cat "$latest.offhost")"
)
test -n "$(find /var/lib/buhguy-monitor/state.json -mmin -10 -print)"
python3 -c 'import json; d=json.load(open("/var/lib/buhguy-monitor/state.json")); assert not d["alerts"] and all(d["status"][n] in ("OK","RUNNING") for n in ("postgres","fns","bank","backup"))'
echo VERIFY_OK >&3
