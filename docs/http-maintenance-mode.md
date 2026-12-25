# Maintenance HTTP mode for an existing installation

This is preparation for a separately approved deployment. It does not activate
the bank or FNS handlers, alter accounting data, or create a backup.

The existing HTTP process serves `/healthz` and receives bank events in the
same process. Its production unit is protected by a maintenance marker, so it
cannot simply be started to obtain a health response. `api-maintenance-server`
is a separate entry point that binds only `127.0.0.1:8787`, creates no database
pool, and hard-disables bank intake. `GET /healthz` retains its existing body
and reports `X-Buhguy-Bank-Intake: paused`; it proves only HTTP availability.
All POST requests return 503 with `Retry-After`, before authentication, parsing,
or access to a database. The separate candidate unit requires the existing
maintenance marker and never starts the existing bank or FNS units. It is not
installed by this change. This does not create receipt or finance read APIs.

The checked-in Android policy retries any HTTP 5xx, keeping the event pending.
The actually installed app version and queue contents on each phone still need
verification. A 503 is not a guarantee of unlimited queue retention or capture
of notifications that Android never delivered to the collector.

## Proposed release and rollback gates

1. Review and test an exact committed SHA and record CI results. Produce and
   verify a sealed runtime using `docs/versioned-runtime-releases-v1.md`; keep
   the currently active release and its verified manifest. The candidate unit is
   a separately reviewed configuration artifact, not part of the sealed runtime.
2. Before asking to deploy, confirm current release and manifest, schema and
   migration compatibility, free disk and WAL, marker, disabled bank/FNS units,
   current Caddy routing and a tested rollback. Never apply REBUILD or migrations
   for this mode. A recent verified external full backup remains outstanding.
3. Only after explicit authorization, publish the verified candidate, select its
   SHA, install and start the separate maintenance unit, and validate TLS,
   `/healthz`, the paused header and 503. Keep the existing bank and FNS units
   disabled and the marker in place. Check disk and confirm no financial rows
   change. Do not mistake HTTP health for bank/FNS or database readiness.
4. On failure, stop only the maintenance HTTP unit, keep the financial handlers
   isolated and use the previously verified release selector and manifest for
   code rollback. Do not roll back or alter the database schema automatically.
   Existing archived backups and credentials must remain untouched.

## Before any bank or FNS activation

Determine pending counts and installed app versions on both phones without
sending their contents or triggering the delivery button. Keep the events and
their evidence. Compare stable identifiers with already saved observations;
duplicates and republished notifications with a new identifier require separate
review. The notification `postTime` is not always the time of the underlying
purchase. The current clean-start guard returns 422 for events before its
cutoff, and the checked-in Android policy makes ordinary 4xx permanent; do not
set `BANK_EVENT_START_AT` to the current time or enable this path as a shortcut.
Review FNS backlog and reconciliation effects independently. The owner must
separately approve any future production deployment, bank/FNS activation,
replay, or catch-up after the queue plan and risks are concrete.
