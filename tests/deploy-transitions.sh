#!/bin/bash
set -euo pipefail
source deploy/clean/deploy-state.sh
state=$(mktemp -d)
trap 'rm -rf -- "$state"' EXIT
operation=deploy
a=$(printf 'a%.0s' {1..40})
b=$(printf 'b%.0s' {1..40})
c=$(printf 'c%.0s' {1..40})
deny() { if "$@"; then echo "unexpected success: $1" >&2; exit 1; fi; }
creates=0
database_identity() { echo "$current_db"; }
create_database() { creates=$((creates+1)); current_db=42:10; }
current_db=42:10
deny prepare_database
test "$creates" = 0
current_db=''
prepare_database
prepare_database
test "$creates" = 1
for current_db in '' 42:11 43:10; do deny prepare_database; done
database_identity() { return 1; }
deny prepare_database
test "$creates" = 1
deny deploy_phase
printf '%s %064d\n' "$a" 0 > "$state/approved"
touch "$state"/{packages,access,units,boundary,bootstrap-complete}
deny deploy_phase
touch "$state/database" "$state/started-$a"
deploy_phase
test "$verify_phase" = bootstrap
old=$a sha=$a
check_update
deny can_rollback
sha=$b
check_update
echo "$a $b" > "$state/updating"
check_update
can_rollback
sha=$a
deny check_update
sha=$c
deny check_update
sha=$b old=$c
deny check_update
old=$b
check_update
test "$previous" = "$a"
can_rollback
touch "$state/migrated-$b"
deny can_rollback
touch "$state/started-$b"
finish_update
test ! -e "$state/updating"
test ! -e "$state/complete"
check_update
deploy_phase
test "$verify_phase" = bootstrap
# Exercise the exact promotion function in a temp dir, never on a host.
verify_live() { return 1; }
deny promote
test ! -e "$state/complete"
verify_live() { return 0; }
promote
deploy_phase
test "$verify_phase" = operational
sha=$c
check_update
echo 'DEPLOY_TRANSITIONS_OK'
