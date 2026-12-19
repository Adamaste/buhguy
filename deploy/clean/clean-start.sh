#!/bin/bash
set -euo pipefail
# Only once on the new host, immediately before admitting traffic.
umask 077
test "$(timedatectl show -p NTPSynchronized --value)" = yes
cd /etc/finance-receipt-collector
set -C
start=$(date -u -d "+1 second" +%Y-%m-%dT%H:%M:%S.000Z)
printf 'BANK_EVENT_START_AT=%s\nBANK_ONLY_PURCHASE_LEDGER_START_AT=%s\nMATCHED_PURCHASE_RECONCILIATION_START_AT=%s\nPREPAYMENT_SETTLEMENT_START_AT=%s\n' "$start" "$start" "$start" "$start" > clean-start.env
