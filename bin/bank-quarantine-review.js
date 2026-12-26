#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import pg from 'pg';
import { pendingQuarantineCount, listPendingQuarantine, inspectQuarantine, confirmQuarantinePurchase } from '../src/bank-quarantine-review.js';
import { createQuarantineGuard } from '../src/bank-quarantine-guard.js';

// Interactive operator tool; not exposed via HTTP or started automatically.
if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
const [action, id, scopeKey, startAt] = process.argv.slice(2);
if (!['count', 'list', 'inspect', 'confirm'].includes(action)) throw new Error('USE count | list [after-id] | inspect <id> | confirm <id> <scope> <start-utc>');
// Unix socket only; the OS user must be separately authorized for peer access.
const pool = new pg.Pool({ host: '/var/run/postgresql', database: 'finance_receipt_collector',
  user: process.env.USER, max: 5, connectionTimeoutMillis: 5000 });
try {
  if (action === 'count') console.log(JSON.stringify({ pending: await pendingQuarantineCount(pool) }));
  if (action === 'list') console.log(JSON.stringify(await listPendingQuarantine(pool, id ?? 0)));
  if (action === 'inspect' || action === 'confirm') {
    const item = await inspectQuarantine(pool, id);
    // Display locally to the operator; never redirect to shared logs.
    console.log(JSON.stringify({ id: item.id, digest: item.digest, alreadyPosted: item.alreadyPosted,
      partiallyIngested: item.partiallyIngested, eventTime: item.event.eventTime, normalized: item.normalized, probable: item.probable }));
    if (action === 'confirm') {
      const expected = `POST ${item.id} ${item.digest}`;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      let answer; try { answer = await rl.question(`Confirm exactly one purchase by typing ${expected}: `); } finally { rl.close(); }
      if (answer !== expected) throw new Error('CONFIRMATION_REQUIRED');
      console.log(JSON.stringify(await confirmQuarantinePurchase(pool, { id: item.id, digest: item.digest, scopeKey, startAt, guard: createQuarantineGuard({ pool }) })));
    }
  }
} catch (error) {
  // Do not print payload, credentials, or raw database errors.
  console.error(error?.message && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'OPERATION_FAILED');
  process.exitCode = 1;
} finally { await pool.end(); }
