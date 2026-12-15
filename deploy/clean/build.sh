#!/bin/bash
set -euo pipefail
exec 3>&1
exec >&2
cd /work
git init -q
git index-pack --stdin </dev/stdin
git archive "$1" bin src db/migrations package.json package-lock.json deploy/runtime-release.mjs scripts/migrate-prod-troika-024.mjs scripts/migrate-prod-bank-only-025.mjs scripts/migrate-prod-bank-only-027.mjs scripts/migrate-prod-prepayment-028.mjs | (mkdir sealed && cd sealed && tar xf -)
cd sealed
npm ci --omit=dev --ignore-scripts --no-audit --no-fund --fetch-retries=1
node deploy/runtime-release.mjs seal --source-root /work --release-dir "$PWD" --sha "$1"
tar czf - . >&3
