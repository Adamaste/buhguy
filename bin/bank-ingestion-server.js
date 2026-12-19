#!/usr/bin/env node
import 'dotenv/config';
import { createPool } from '../src/database.js';
import { createBankIngestionServer } from '../src/bank-ingestion-http.js';

const start = process.env.BANK_EVENT_START_AT;
if (!start) throw new Error('BANK_EVENT_START_AT is required');
const pool = createPool();
const host = process.env.BANK_INGESTION_BIND_HOST || '127.0.0.1';
const port = Number(process.env.BANK_INGESTION_PORT || 8787);
const server = createBankIngestionServer({ pool, eventStartAt: start });
server.listen(port, host, () => process.stderr.write(`bank ingestion listening on ${host}:${port}\n`));
const shutdown = async () => { server.close(); await pool.end(); };
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
