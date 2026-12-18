#!/bin/bash
# Called under the maintenance lock. No commands here enable a service.
prepare_database() {
  # Never adopt an existing database, even an empty one, on a resumed install.
  local stamp=$state/created-database identity
  identity=$(database_identity) || return 1
  if [[ -e $stamp || -L $stamp ]]; then
    [[ -f $stamp && ! -L $stamp && $identity =~ ^[0-9]+:[0-9]+$ &&
       $(cat "$stamp") == "$identity" ]] || return 1
    return 0
  fi
  [[ -z $identity ]] || return 1
  create_database || return 1
  identity=$(database_identity) || return 1
  [[ $identity =~ ^[0-9]+:[0-9]+$ ]] || return 1
  (set -C; printf '%s\n' "$identity" > "$stamp")
}

deploy_phase() {
  local marker
  for marker in approved packages access database units boundary bootstrap-complete; do
    [[ -f $state/$marker && ! -L $state/$marker ]] || return 1
  done
  [[ $(cat "$state/approved") =~ ^[a-f0-9]{40}\ [a-f0-9]{64}$ ]] || return 1
  verify_phase=bootstrap
  if [[ -e $state/complete || -L $state/complete ]]; then
    [[ -f $state/complete && ! -L $state/complete ]] || return 1
    verify_phase=operational
  fi
}

check_update() {
  # current can already point at the target after a lost SSH connection.
  previous=$old
  [[ $old =~ ^[a-f0-9]{40}$ && $sha =~ ^[a-f0-9]{40}$ ]] || return 1
  if [[ -e $state/updating || -L $state/updating ]]; then
    [[ -f $state/updating && ! -L $state/updating ]] || return 1
    local record
    record=$(cat "$state/updating") || return 1
    [[ $record =~ ^([a-f0-9]{40})\ ([a-f0-9]{40})$ ]] || return 1
    previous=${BASH_REMATCH[1]}
    [[ $record == "$previous $sha" && $previous != "$sha" &&
       ( $old == "$sha" || $old == "$previous" ) ]] || return 1
  else
    [[ -f $state/started-$old ]] || return 1
  fi
}

can_rollback() {
  [[ $operation == deploy && $previous != "$sha" && ! -e $state/migrated-$sha &&
     ! -L $state/migrated-$sha && -f $state/updating ]]
}

finish_update() {
  if [[ -f $state/updating ]]; then
    mv "$state/updating" "$state/verified-$sha"
  fi
}

promote() {
  # A separate process keeps errexit effective inside the live checks even
  # when callers inspect the return status. Never trust a stale success flag.
  verify_live || return 1
  touch "$state/complete"
}
