#!/bin/bash
set -euo pipefail
test "$(readlink "$root/current")" = "$sha"
node "$root/current/deploy/runtime-release.mjs" verify --release-dir "$root/$sha" --sha "$sha" --manifest-sha256 "$(sha256sum "$root/current/release-manifest.json"|cut -d' ' -f1)"
pg_isready -q
for unit in postgresql@18-main finance-bank-ingestion caddy receipt-collector-sync.timer receipt-collector-pg-backup.timer buhguy-monitor.timer; do systemctl is-active --quiet "$unit"; done
health
curl -fsS --max-time 10 "https://$domain/healthz" | grep -Eq '"status" *: *"ok"'
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and has_table_privilege('chatgpt_reader',c.oid,'SELECT,INSERT,DELETE,UPDATE')")" = 0
test "$(systemctl show receipt-collector-sync -p Result --value)" = success
test -n "$(systemctl show receipt-collector-sync -p ExecMainExitTimestamp --value)"
test "$(sql -c "select count(*) from bank_device_credentials c join bank_sources s on s.id=c.bank_source_id where c.enabled and s.enabled and c.revoked_at is null and c.secret_hash ~ '^[0-9a-f]{64}$'")" = "$devices"
test "$(sql -c "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='chatgpt_accounting' and c.relkind='v' and has_table_privilege('chatgpt_reader',c.oid,'SELECT') and not has_table_privilege('chatgpt_reader',c.oid,'INSERT,DELETE,UPDATE')")" = 30
test "$(sql -c "select count(*) from receipts")" -ge "$minreceipts"
test "$(sql -c "select count(*) from receipt_items")" -ge "$minitems"
start=$(sed -n 's/^BANK_EVENT_START_AT=//p' /etc/finance-receipt-collector/clean-start.env)
[[ $start =~ ^[0-9TZ:.-]+$ ]]
test "$(sql -c "select count(*) from bank_event_observations where event_time is null or event_time < '$start'::timestamptz")" = 0
test "$(sql -c "select count(*) from ledger_entries where event_at < '$start'::timestamptz")" = 0
test -n "$(find /run/buhguy-backup/verified -mmin -1560 -print)"
test -n "$(find /var/lib/buhguy-monitor/state.json -mmin -10 -print)"
python3 -c 'import json; d=json.load(open("/var/lib/buhguy-monitor/state.json")); assert not d["alerts"] and all(d["status"][n] in ("OK","RUNNING") for n in ("postgres","fns","bank","backup"))'
echo VERIFY_OK >&3
