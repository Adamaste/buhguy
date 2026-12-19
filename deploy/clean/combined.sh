#!/bin/bash
set -Eeuo pipefail
trap 'echo FAILED_STAGE_$LINENO >&2' ERR
umask 077
cd /sandbox
chmod 755 .
mkdir data releases
chown postgres data
chmod 755 releases
cat > input
tar xf input sha manifest release.tgz
sha=$(cat sha)
hash=$(cat manifest)
export MIN_BYTES=16777216
for pass in 1 2; do
  bash /kit/select.sh "$PWD/releases" "$sha" "$hash" publish release.tgz
  bash /kit/select.sh "$PWD/releases" "$sha" "$hash" activate
  if [[ $pass = 1 ]]; then
    (cd data; gosu postgres env CLEAN_ONLY=1 TRIAL_DIR=/sandbox/data bash /kit/sandbox.sh) < input
  fi
  cd /sandbox/releases/current
  gosu postgres env PGHOST=/sandbox/data PGDATABASE=finance_receipt_collector PGUSER=receipt_collector BANK_EVENT_START_AT=2099-01-01T00:00:00.000Z node --input-type=module <<'JS'
import {createPool,assertSchemaCurrent} from './src/database.js';
import {createBankIngestionServer} from './src/bank-ingestion-http.js';
import assert from 'node:assert/strict';
const pool=createPool();
await assertSchemaCurrent(pool);
const row=await pool.query('select count(*) from bank_device_credentials c join bank_sources s on s.id=c.bank_source_id where c.enabled and s.enabled and c.revoked_at is null');
assert.equal(row.rows[0].count,'2');
const server=createBankIngestionServer({pool,eventStartAt:process.env.BANK_EVENT_START_AT});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
assert.equal((await (await fetch('http://127.0.0.1:'+server.address().port+'/healthz')).json()).status,'ok');
server.close();
await pool.end();
JS
  cd /sandbox
  test "$(gosu postgres psql -h /sandbox/data -XAtq -d finance_receipt_collector -c 'select count(*),count(distinct fns_id),(select count(*) from receipt_items),(select count(*) from bank_device_credentials where enabled and revoked_at is null) from receipts')" = "$(cat data/db/counts)"
done
echo APP_OK
