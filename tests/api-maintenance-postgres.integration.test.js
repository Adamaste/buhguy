import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { assertDisposableLocalTestDatabase } from '../scripts/assert-disposable-local-test-database.js';
import { createBankIngestionServer } from '../src/bank-ingestion-http.js';
import { createBankSource } from '../src/bank-ingestion.js';
import { createBankDeviceCredential } from '../src/bank-device-auth.js';
import { migrate } from '../src/database.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;
integration('maintenance HTTP never writes synthetic financial data or acknowledges queued events', async () => {
  assertDisposableLocalTestDatabase(process.env.TEST_DATABASE_URL);
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let server;
  try {
    await migrate(pool);
    const sourceKey = `synthetic-maintenance-${process.pid}`;
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic phone' });
    const credential = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic phone' });
    const counts = async () => (await pool.query(`SELECT
      (SELECT count(*) FROM bank_event_observations) AS observations,
      (SELECT count(*) FROM bank_transactions) AS transactions,
      (SELECT count(*) FROM business_events) AS events,
      (SELECT count(*) FROM ledger_entries) AS entries,
      (SELECT count(*) FROM ledger_postings) AS postings,
      (SELECT count(*) FROM bank_device_credentials) AS credentials`)).rows[0];
    const before = await counts();
    let queries = 0;
    const watchedPool = { query: (...args) => { queries++; return pool.query(...args); },
      connect: (...args) => { queries++; return pool.connect(...args); } };
    server = createBankIngestionServer({ pool: watchedPool, bankIntakeDisabled: true });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const event = { sourceKey, sourceEventId: 'synthetic-queued-old', observedAt: '2026-01-01T10:00:00Z',
      eventTime: '2026-01-01T09:59:00Z', payload: { amount: '12.50', currency: 'RUB', direction: 'DEBIT' } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${base}/api/v1/bank/events`, { method: 'POST',
        headers: { authorization: `Bearer ${credential.token}`, 'content-type': 'application/json' }, body: JSON.stringify(event) });
      assert.equal(response.status, 503);
      assert.equal((await response.json()).code, 'BANK_INTAKE_PAUSED');
    }
    assert.equal(queries, 0);
    assert.deepEqual(await counts(), before);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
});
