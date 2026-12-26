#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { createReceiptsReadServer } from '../src/receipts-read-http.js';
import { assertReceiptsReadRole } from '../src/receipts-read-role.js';

// Only systemd-provided credentials; token never appears in argv or logs.
const dir = process.env.CREDENTIALS_DIRECTORY;
if (!dir || !path.isAbsolute(dir)) throw new Error('CREDENTIALS_UNAVAILABLE');
const token = (await fs.readFile(path.join(dir, 'receipts-api-token'), 'utf8')).trim();
if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('CREDENTIALS_INVALID');
const pool = new pg.Pool({ host: '/var/run/postgresql', port: 5432, database: 'finance_receipt_collector',
  user: 'buhguy_receipts_ro', password: '', ssl: false, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
try {
  await assertReceiptsReadRole(pool);
  const server = createReceiptsReadServer({ pool, token });
  server.listen(8788, '127.0.0.1', () => process.stderr.write('receipts read API listening locally\n'));
  const stop = () => server.close(async () => { await pool.end(); process.exit(0); });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} catch {
  process.stderr.write('receipts read API preflight failed\n');
  await pool.end();
  process.exitCode = 1;
}
