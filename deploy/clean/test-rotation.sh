#!/bin/bash
set -euo pipefail
test "$PGHOST" = /sandbox || test "$PGHOST" = /sandbox/data
cd "$PGHOST"
mkdir spool
sed -e "s|/var/backups/receipt-collector/postgres|$PGHOST/spool|" -e "s|/run/buhguy-backup/verified|$PGHOST/stamp|" -e "s|/var/run/postgresql|$PGHOST|" -e 's/1879048192/1/' /kit/backup.sh > test.sh
bash test.sh
sleep 1
bash test.sh
if bash test.sh; then exit 1; fi
cd spool
test "$(find . -name '*.dump'|wc -l)" = 2
for f in *.dump; do sha256sum "$f" > "$f.offhost"; done
sed 's/^pg_dump .*$/false/' ../test.sh > fail.sh
if bash fail.sh; then exit 1; fi
test "$(find . -name '*.dump'|wc -l)" = 2
sleep 1
bash ../test.sh
test "$(find . -name '*.dump'|wc -l)" = 2
test "$(find . -name '*.offhost'|wc -l)" = 1
test -z "$(find . -name '.pending.*' -print)"
echo ROTATION_OK
