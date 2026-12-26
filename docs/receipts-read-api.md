# Receipts read API candidate

Preparation only. No production deployment, grants, credential creation, Caddy
reload or service start is authorized by the existence of this candidate.
The running quarantine is a separate service and release.

## Existing interface and contract

The inspected repository contains the bank-notification Android collector, CLI,
and the BlazeSQL semantic PostgreSQL views. No receipt-viewing HTTP frontend or
calls to `/api/v1/receipts` were found in the repository or the installed
releases. The existing CLI `list`/`show` calls FNS, not an installed receipt HTTP
API. BlazeSQL connects to PostgreSQL, not this HTTP endpoint. Therefore the
following is a **new proposed contract**, not a proven existing UI contract:

- `GET /api/v1/receipts?limit=50&before=<id>`: descending keyset page, returning
  `{receipts, nextBefore}`; ID and decimal values are strings.
- `GET /api/v1/receipts/<id>`: `{receipt}` including fiscal identifiers.
- `GET /api/v1/receipts/<id>/items?limit=50&afterPosition=<position>`:
  `{receiptId, items, nextAfterPosition}`.

`limit` is 1–100, default 50. Missing records return 404, malformed pagination
400, unsupported methods 405, unauthenticated requests 401 and backend errors
503. No endpoint modifies data. No FNS, bank, ingestion, migration, ledger or
notification module is started or imported. Existing receipts are read directly
from the installed `chatgpt_accounting.receipts` and `.receipt_items` views;
raw receipts and bank credentials are inaccessible to the service role.

## Security boundary

The loopback-only process requires a separate 32-byte random owner token encoded
as 64 lowercase hex characters, supplied in the `Authorization: Bearer ...`
header over HTTPS. This is a **single-owner, global receipt access** credential,
not multi-user or per-household authorization. Do not reuse Android/FNS/BlazeSQL
credentials. No token, request, receipt content, query string or authorization
header is written by the service to stdout/journal. Responses use `no-store`,
all routes require authentication, and there is no CORS or unauthenticated data
endpoint. Missing or invalid credentials stop startup or return 401. A token
rotation requires coordinated replacement of the root-only source and clients.

systemd `LoadCredential` reads `/etc/buhguy/receipts-api.token` into a protected
credential file exposed only to the service user; no token appears in unit,
source, argv, GitHub or environment values. Provision the random token and its
client copy through an approved protected channel; never post it in chat or
terminal history. The supplied Caddy 2.6.x snippet uses `skip_log` for these
paths; verify the **complete effective Caddy configuration** does not log the
headers, URL or body elsewhere before routing production data.

`receipts-read-role.sql` proposes a new peer-authenticated OS/DB role with SELECT
only on the two existing semantic views. It does not grant rights on the base
financial tables. At startup the role guard rejects elevated/parent roles,
persistent table writes, schema CREATE, direct reads of base receipt/raw or
device-credential tables, and missing view access. Each query also uses an
explicit repeatable-read, read-only transaction and short timeouts. PostgreSQL
may grant temporary-table privileges via PUBLIC: these do not grant writes to
existing financial tables, and the service does not accept arbitrary SQL.
Before production, check inherited/public privileges, view owners/definitions
and row-security semantics against this single-owner model; fail closed if they
do not match the reviewed setup. Never broaden privileges to make checks pass.

## Proposed isolated installation and rollback

1. Recheck the exact sealed artifact/CI, free space and WAL headroom, existing
   view definitions/owners and privileges, and that quarantine and its marker
   remain active. The absence of a fresh verified full production backup remains
   a risk. No existing receipt, account, bank or quarantine table is altered.
2. With separate owner permission, create the dedicated OS/DB role, grant only
   the two view SELECTs, provision a root-only owner token and install the
   versioned runtime with `receipts-read-current` pointing to it. Do not reuse
   or move `bank-quarantine-current`. Keep the old #203 runtime untouched.
3. Start the new service on `127.0.0.1:8788`, verify peer role and authenticated
   synthetic/authorized read without logging data. Insert the supplied receipt
   matcher/handle in the **existing** Caddy site block, validate the entire
   config, and verify bank POST and `/healthz` still target port 8787. Reload
   Caddy only after separate authorization and a complete config backup.
4. If checks fail, remove only the newly added Caddy receipt matcher/handle and
   stop the new service; preserve quarantine, its inbox and all data. Keep the
   new role and token unless separate removal is explicitly authorized. Check
   that bank POST and health continue to resolve to #203.

No actual Caddy update, service installation, UI compatibility or production
receipt retrieval has been performed. The versioned CI artifact and synthetic
tests are prerequisites, not authorization or evidence of live compatibility.
