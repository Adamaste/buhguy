# Bank quarantine prototype: preparation only

This is a candidate for review, not permission to deploy. It extends Draft PR #202
without changing its maintenance endpoint. It contains a separate systemd unit,
but no automatic migration or bulk replay/catch-up job.

## Behavior

The separate HTTP handler authenticates the existing device credential and stores
the received event, including absent or untrusted event time, in a private schema.
It does not insert observations, bank transactions, business events or postings,
and does not run reconciliation or FNS. Its database role must lack write rights to
those tables. Quarantine authentication does not update `last_used_at`. The API acknowledges `created` or `duplicate` only after
a successful transaction COMMIT with local synchronous WAL flush. PostgreSQL does
not provide an independent external backup; loss of this server can still lose an
acknowledged event. A lost or ambiguous commit is retried and a stable event ID is
deduplicated per source. Reused IDs with changed content are durably retained as
separate conflicting variants and block manual posting until independently resolved.
This avoids an endless retry while preserving both versions for review.
An event without a valid ID or with unsupported structure returns 503 and remains
on a compatible Android client. Unauthenticated events are never stored. A repost
with a new ID is held as a separate inbox item; it is not proof of a new purchase.

The SQL file is a proposed standalone schema, outside the migration directory.
It must not be applied to production without separate approval. It has no automatic
retention or deletion. The application role in the synthetic test can access the
inbox and authenticate devices but is denied insertion into financial tables.

Each POST is serialized and checks free space, free inodes and WAL both before
authentication and immediately before writing. It returns 503 on measurement,
connection or WAL errors, less than 1792 MiB available, under 10,000 free inodes,
or over 256 MiB in WAL. These are conservative operation stops, not guarantees
against rapid growth from another writer. No files are removed and PostgreSQL is
never stopped. Deployment must first prove that `/`, PGDATA, WAL and the inbox's
tablespace are on the same filesystem; the runtime guard checks `/` and cannot
itself prove that mapping. The proposed inbox uses `pg_default`; recheck the
actual tablespace after any schema change. A stopped service, Caddy outage or rapid disk change can
still affect delivery. Health is liveness only and does not promise intake works.
The operator CLI repeats the same guard before ingestion and before posting; a
failure between these stages leaves an explicitly flagged partial observation.

The operator-only local Unix-socket CLI `bin/bank-quarantine-review.js` supports
`count`, `list [after-id]`, `inspect <id>` and `confirm <id> <scope> <start-utc>`.
Inspect checks identical payloads across sources in the inbox/history and nearby
amount/currency within 24 hours; these are conservative hints, not exhaustive
duplicate detection. Identical real purchases may require extra review. Confirm
requires an interactive terminal and typing the exact displayed ID and digest.
One specific event is passed through the existing ingestion and single-purchase
writer under a shared advisory lock for all quarantine confirmations; probable
matches, invalid times, unknown or non-purchase events are
blocked. A crash can leave a bank observation without a ledger or posted marker;
`list` and `inspect` flag that condition as `partiallyIngested`; retrying the same
ID uses existing idempotency checks. There is no bulk operation.
The current CLI does not supply the additional Alfa-specific cutoff; the existing
writer blocks such events rather than assuming they are eligible.
An incomplete confirmation may leave a normalized bank transaction that existing
catch-up paths could later pick up. Keep bank/FNS and catch-up isolated until any
such incomplete operation has been resolved and the entire accounting path has
been reviewed. These checks do not prove safety against a concurrent external writer.
Do not run confirmation on production without separate approval and a writer/
concurrency review. Operator output can contain private financial information;
never redirect it to shared logs, chats or GitHub.

## Before any production decision

- Confirm phone versions, pending queue sizes, actual retry behavior, Caddy request
  limits and currently available disk/WAL. Background WorkManager retries can run
  even without opening the app.
- Obtain a fresh full externally verified backup, or explicitly agree how its
  absence affects the deployment risk. Establish a disk-capacity stop policy.
- Independently review schema/role ownership and least privilege, credentials,
  transport, timeout handling, the unprocessed inbox, resource limits,
  and preservation of existing isolation. The synthetic test is not a VPS test.
- Verify successful CI of the standalone managed process and its rollback,
  the exact artifact and production dependencies. Do not remove the marker
  or alter the bank/FNS units as part of this prototype.
- Independently review and authorize the one-event confirmation workflow;
  no automatic conversion from inbox to expenses exists here. Handle duplicate
  identities with changed content without losing the client queue. A timestamp
  cutoff alone cannot prove that a republished event represents a new purchase.
- FNS requires independent review of its last failure, authorization and any
  catch-up/accounting paths before a separately approved start.

## Proposed staged deployment and rollback

1. Keep the existing bank/FNS units isolated. Recheck active processes, marker,
   PostgreSQL, disk and WAL, existing release/manifest, and take a fresh external
   full backup with an actual isolated restore. Resolve any exception separately.
2. Review exact source and signed/hashed release artifact; test startup and
   rollback on a disposable systemd VM using only synthetic credentials. Verify
   Caddy preserves the retry semantics and does not return permanent errors to the
   current Android clients. Obtain separate owner authorization for deployment,
   the database schema/role changes and the intended intake behavior.
3. If approved, install the candidate and a dedicated least-privilege role and
   separate inbox schema, without activating existing bank/FNS services. Check
   the actual role cannot modify any accounting tables. Verify filesystem mapping
   and the operation-specific disk guard before routing any phone traffic.
4. Only after explicit permission, enable the separately managed inbox and perform
   a bounded delivery test; verify persisted data before any acknowledgement,
   both phone credentials, lack of financial writes and resource headroom. Unknown
   and republished events remain for human review, never automatic expenses.
5. On failure stop the new inbox and route bank POSTs to retryable 503, restore the
   previously verified application release if needed, and keep the existing marker.
   Preserve the inbox and all its data: phones may already have marked messages
   SENT. Do not roll back by dropping the schema or replaying its contents. A
   complete review and tested promotion workflow is a separate future stage.

The previously installed ae78 runtime manifest was checked read-only; a real
rollback of a deployed version has not yet been rehearsed. PR #202 is a dependency
for review, not permission to install or merge either change.

## Synthetic tests

`node --test tests/bank-quarantine.test.js`

`tests/run-bank-quarantine-local-postgres.ps1` creates an independent local C:
test cluster with random identity and port, synthetic credentials/events and a
restricted role; it checks the location and stops only its own cluster. It does
not connect to the VPS or use real backups. Requires local PostgreSQL 18 tools,
Node and project dependencies. The cluster is retained stopped for inspection.
