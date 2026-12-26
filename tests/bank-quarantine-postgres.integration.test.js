import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { assertDisposableLocalTestDatabase } from '../scripts/assert-disposable-local-test-database.js';
import { createBankQuarantineServer } from '../src/bank-quarantine-http.js';
import { createBankSource } from '../src/bank-ingestion.js';
import { createBankDeviceCredential } from '../src/bank-device-auth.js';
import { migrate } from '../src/database.js';

const integration = process.env.TEST_DATABASE_URL ? test : test.skip;
integration('isolated quarantine durably receives synthetic events without touching finance', async () => {
  assertDisposableLocalTestDatabase(process.env.TEST_DATABASE_URL);
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  let restricted; let server;
  try {
    await migrate(pool);
    await pool.query(await fs.readFile(new URL('../deploy/inplace/quarantine-schema.sql', import.meta.url), 'utf8'));
    const sourceKey = `synthetic-quarantine-${process.pid}`;
    await createBankSource(pool, { sourceKey, sourceType: 'ANDROID_NOTIFICATION', displayName: 'Synthetic' });
    const one = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic 1' });
    const two = await createBankDeviceCredential(pool, { sourceKey, displayName: 'Synthetic 2' });
    await pool.query(`CREATE ROLE quarantine_synthetic LOGIN;
      GRANT USAGE ON SCHEMA public, buhguy_quarantine TO quarantine_synthetic;
      GRANT SELECT (id,secret_hash,enabled,revoked_at,credential_key,bank_source_id), UPDATE(last_used_at) ON public.bank_device_credentials TO quarantine_synthetic;
      GRANT SELECT (id,source_key,enabled) ON public.bank_sources TO quarantine_synthetic;
      GRANT SELECT, INSERT ON buhguy_quarantine.inbox TO quarantine_synthetic;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA buhguy_quarantine TO quarantine_synthetic`);
    const url = new URL(process.env.TEST_DATABASE_URL); url.username = 'quarantine_synthetic';
    restricted = new pg.Pool({ connectionString: url.toString() });
    await assert.rejects(restricted.query('INSERT INTO public.bank_transactions DEFAULT VALUES'), error => error.code === '42501');
    const counts = async () => (await pool.query(`SELECT (SELECT count(*) FROM bank_event_observations) observations,
      (SELECT count(*) FROM bank_transactions) transactions, (SELECT count(*) FROM business_events) events,
      (SELECT count(*) FROM ledger_entries) entries, (SELECT count(*) FROM ledger_postings) postings`)).rows[0];
    const before = await counts();
    server = createBankQuarantineServer({ pool: restricted });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/bank/events`;
    const event = { sourceKey, sourceEventId: 'synthetic-old', observedAt: 'untrusted', eventTime: null, payload: { text: 'synthetic only' } };
    const post = (item, token) => fetch(base, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(item) });
    let response = await post(event, one.token); assert.equal(response.status, 201); assert.equal((await response.json()).status, 'created');
    response = await post(event, two.token); assert.equal(response.status, 200); assert.equal((await response.json()).status, 'duplicate');
    response = await post({ ...event, payload: { text: 'different' } }, one.token); assert.equal(response.status, 503);
    response = await post({ ...event, sourceEventId: 'synthetic-repost' }, one.token); assert.equal(response.status, 201);
    response = await post({ ...event, sourceEventId: 'unauthorized' }, 'invalid'); assert.equal(response.status, 503);
    const parallel = await Promise.all([post({ ...event, sourceEventId: 'simultaneous' }, one.token), post({ ...event, sourceEventId: 'simultaneous' }, two.token)]);
    assert.deepEqual(parallel.map(item => item.status).sort(), [200, 201]);
    const inbox = await pool.query('SELECT event FROM buhguy_quarantine.inbox ORDER BY id');
    assert.equal(inbox.rowCount, 3);
    assert.equal(inbox.rows[0].event.observedAt, 'untrusted');
    assert.deepEqual(await counts(), before);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (restricted) await restricted.end();
    await pool.end();
  }
});
