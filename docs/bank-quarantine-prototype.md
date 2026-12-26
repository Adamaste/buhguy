# Bank quarantine prototype: preparation only

This is not a production deployment instruction. It extends Draft PR #202 without
changing its maintenance endpoint. There is deliberately no automatically started
service, migration registration, production configuration or promotion/replay job.

## Behavior

The separate HTTP handler authenticates the existing device credential and stores
the received event, including absent or untrusted event time, in a private schema.
It does not insert observations, bank transactions, business events or postings,
and does not run reconciliation or FNS. Its database role must lack write rights to
those tables. Authentication updates only credential `last_used_at` as in the
existing implementation. The API acknowledges `created` or `duplicate` only after
a successful transaction COMMIT with local synchronous WAL flush. PostgreSQL does
not provide an independent external backup; loss of this server can still lose an
acknowledged event. A lost or ambiguous commit is retried and a stable event ID is
deduplicated per source. Reused IDs with changed content return 503, not success.
An event without a valid ID or with unsupported structure returns 503 and remains
on a compatible Android client. Unauthenticated events are never stored. A repost
with a new ID is held as a separate inbox item; it is not proof of a new purchase.

The SQL file is a proposed standalone schema, outside the migration directory.
It must not be applied to production without separate approval. It has no automatic
retention or deletion. The application role in the synthetic test can access the
inbox and authenticate devices but is denied insertion into financial tables.

## Before any production decision

- Confirm phone versions, pending queue sizes, actual retry behavior, Caddy request
  limits and currently available disk/WAL. Background WorkManager retries can run
  even without opening the app.
- Obtain a fresh full externally verified backup, or explicitly agree how its
  absence affects the deployment risk. Establish a disk-capacity stop policy.
- Independently review schema/role ownership and least privilege, credentials,
  transport, timeout handling, monitoring of unprocessed rows, resource limits,
  and preservation of existing isolation. The synthetic test is not a VPS test.
- Build and test a standalone managed process and its startup/restart/rollback;
  verify the exact artifact and production dependencies. Do not remove the marker
  or alter the bank/FNS units as part of this prototype.
- Design and test a separate, explicitly approved review/promotion workflow;
  no automatic conversion from inbox to expenses exists here. Handle duplicate
  identities with changed content without losing the client queue. A timestamp
  cutoff alone cannot prove that a republished event represents a new purchase.
- FNS requires independent review of its last failure, authorization and any
  catch-up/accounting paths before a separately approved start.

## Synthetic tests

`node --test tests/bank-quarantine.test.js`

`tests/run-bank-quarantine-local-postgres.ps1` creates an independent local C:
test cluster with random identity and port, synthetic credentials/events and a
restricted role; it checks the location and stops only its own cluster. It does
not connect to the VPS or use real backups. Requires local PostgreSQL 18 tools,
Node and project dependencies. The cluster is retained stopped for inspection.
