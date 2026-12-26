#!/usr/bin/env node
import pg from 'pg';
import { createBankQuarantineServer } from '../src/bank-quarantine-http.js';
import { createQuarantineGuard } from '../src/bank-quarantine-guard.js';
import { assertQuarantineRole } from '../src/bank-quarantine-role.js';

// Dedicated peer-authenticated role and local-only socket. No env-provided URL.
const pool = new pg.Pool({ host: '/var/run/postgresql', port: 5432, database: 'finance_receipt_collector',
  user: 'buhguy_quarantine', password: '', ssl: false, max: 2, connectionTimeoutMillis: 5000,
  statement_timeout: 5000 });
try {
  await assertQuarantineRole(pool);
  const guard = createQuarantineGuard({ pool });
  const server = createBankQuarantineServer({ pool, guard });
  server.listen(8787, '127.0.0.1', () => process.stderr.write('bank quarantine: listening locally\n'));
  const stop = () => server.close(async () => { await pool.end(); process.exit(0); });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch {
  process.stderr.write('bank quarantine: preflight failed\n');
  await pool.end();
  process.exitCode = 1;
}
