import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

test('maintenance entrypoint listens on loopback and never enables bank delivery from environment', async () => {
  const reservation = net.createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, ['bin/api-maintenance-server.js'], {
    env: { ...process.env, BUHGUY_MAINTENANCE_HTTP_PORT: String(port),
      DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:1/synthetic',
      BANK_ONLY_PURCHASE_LEDGER_ENABLED: 'true', BANK_EVENT_START_AT: 'invalid' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  let diagnostics = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { diagnostics += chunk; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let response;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (child.exitCode !== null) throw new Error('maintenance server exited before listening');
      try { response = await fetch(`${base}/healthz`); break; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
    }
    assert.ok(response, 'maintenance server did not start');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
    assert.equal(response.headers.get('x-buhguy-bank-intake'), 'paused');
    const bank = await fetch(`${base}/api/v1/bank/events`, { method: 'POST', body: 'synthetic' });
    assert.equal(bank.status, 503);
    assert.deepEqual(await bank.json(), { status: 'unavailable', code: 'BANK_INTAKE_PAUSED' });
    assert.doesNotMatch(diagnostics, /synthetic:synthetic|DATABASE_URL/);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await exited;
  }
});

test('maintenance entrypoint rejects invalid ports instead of changing its binding', () => {
  for (const port of ['0', '65536', '127.0.0.1:8787', 'not-a-port']) {
    const result = spawnSync(process.execPath, ['bin/api-maintenance-server.js'], {
      env: { ...process.env, BUHGUY_MAINTENANCE_HTTP_PORT: port }, encoding: 'utf8', timeout: 5000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid maintenance HTTP port/);
  }
});
