#!/usr/bin/env node
// This entry point never enables the bank intake and creates no database pool.
import { createBankIngestionServer } from '../src/bank-ingestion-http.js';

const rawPort = process.env.BUHGUY_MAINTENANCE_HTTP_PORT ?? '8787';
if (!/^[1-9]\d{0,4}$/.test(rawPort) || Number(rawPort) > 65535) throw new Error('Invalid maintenance HTTP port');
const server = createBankIngestionServer({ bankIntakeDisabled: true,
  matchedPurchaseCanary: { enabled: false }, bankOnlyPurchaseOptIn: { enabled: false } });
server.listen(Number(rawPort), '127.0.0.1', () => process.stderr.write('maintenance HTTP listening on loopback\n'));
const shutdown = () => server.close();
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
