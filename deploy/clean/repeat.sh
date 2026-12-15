#!/bin/bash
set -euo pipefail
cd /work
mkdir releases
cat > sealed.tgz
export MIN_BYTES=16777216
for pass in 1 2; do
  bash /kit/select.sh /work/releases "$1" "$2" publish sealed.tgz
  bash /kit/select.sh /work/releases "$1" "$2" activate
  test "$(readlink releases/current)" = "$1"
  node releases/current/deploy/runtime-release.mjs verify --release-dir "/work/releases/$1" --sha "$1" --manifest-sha256 "$2"
done
test -s releases/current/bin/bank-ingestion-server.js
echo REPEAT_OK
