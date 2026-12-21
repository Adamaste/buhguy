#!/bin/bash
# Called over pinned SSH. All inputs are unpacked under private tmpfs.
set -Eeuo pipefail
umask 077
export LC_ALL=C
exec 3>&1
exec >/dev/null
trap 'echo FAILED_STAGE_$LINENO >&2' ERR
work=$PWD
export work
source "$work/params"
exec 9>/run/lock/buhguy-maintenance.lock
flock -n 9
bank=finance-bank-ingestion.service
sync=receipt-collector-sync
backup=receipt-collector-pg-backup
state=/var/lib/buhguy-recovery
source "$work/deploy-state.sh"
sql(){ runuser -u postgres -- psql -XAtq -v ON_ERROR_STOP=1 -d "$db" "$@"; }
health(){
  for i in {1..20}; do
    if curl --max-time 3 -fsS http://127.0.0.1:8787/healthz | grep -Eq '"status" *: *"ok"'; then return 0; fi
    sleep 1
  done
  return 1
}
space(){
  test "$(df --output=avail -BM / | tail -1 | tr -dc 0-9)" -ge "$minfree"
  test "$(df --output=iavail / | tail -1)" -gt 12000
}
space
if [[ $operation == collect || $operation == acknowledge ]]; then
  cd /var/backups/receipt-collector/postgres
  if [[ ! -e .lock && $operation == collect ]]; then
    if compgen -G 'finance-*.dump' >/dev/null; then exit 1; fi
    echo EMPTY >&3
    exit 0
  fi
  exec 8<.lock
  flock -n 8
  if [[ $operation == collect ]]; then
    shopt -s nullglob
    for dump in finance-*.dump; do
      [[ $dump =~ ^finance-[0-9]{8}T[0-9]{6}Z\.dump$ && -f $dump && ! -L $dump ]]
      if [[ -f $dump.offhost ]]; then
        test ! -L "$dump.offhost"
        test "$(sha256sum "$dump")" = "$(cat "$dump.offhost")"
      else
        test ! -L "$dump.sha256"
        test "$(sha256sum "$dump")" = "$(cat "$dump.sha256")"
        tar cf - "$dump" "$dump.sha256" >&3
        exit 0
      fi
    done
    echo EMPTY >&3
  else
    [[ $name =~ ^finance-[0-9]{8}T[0-9]{6}Z\.dump$ ]]
    [[ -f $name && ! -L $name && -f $name.sha256 && ! -L $name.sha256 ]]
    test "$(cat "$name.sha256")" = "$checksum  $name"
    test "$(sha256sum "$name")" = "$checksum  $name"
    runuser -u postgres -- bash -c 'set -C; sha256sum "$1" > "$1.offhost"' _ "$name"
    echo VERIFY_OK >&3
  fi
  exit 0
fi
if [[ $operation = capture ]]; then
  if [[ -f $state/bootstrap-complete && ! -e $state/complete ]]; then
    deploy_phase
    test "$verify_phase" = bootstrap
    test -s /etc/finance-receipt-collector/clean-start.env
    touch "$work/bootstrap"
  fi
  # Never resize the host's /run. The private mount dies with the capture processes.
  unshare --mount --propagation private -- bash "$work/capture.sh"
  exit 0
fi
if [[ $operation = verify ]]; then
  deploy_phase
  test ! -e "$state/updating"
  test -f "$state/started-$sha"
  verify_phase=operational
  verify_live() {
    export -f sql health space
    export root sha db domain devices minfree minreceipts minitems verify_phase operation state
    bash "$work/verify.sh"
  }
  promote
  exit 0
fi
test "$root" = /opt/accountant/releases
if [[ $operation = rebuild ]]; then
  test "$(cat /etc/machine-id)" = "$machine"
  if [[ ! -e $state/approved ]]; then
    for p in /var/lib/postgresql /etc/finance-receipt-collector /opt/accountant /etc/datadog-agent; do
      if [[ -e $p ]]; then echo E_NOT_CLEAN >&2; exit 1; fi
    done
    install -d -m700 "$state"
    printf '%s %s\n' "$sha" "$snapshot" > "$state/approved"
  fi
  test "$(cat "$state/approved")" = "$sha $snapshot"
  test ! -e "$state/updating"
  if [[ -e $state/bootstrap-complete || -e $state/complete ]]; then
    deploy_phase
    test "$verify_phase" = bootstrap
    source "$work/verify.sh"
    exit 0
  fi
  if [[ ! -e $state/packages ]]; then
    umask 022
    source "$work/install.sh"
    umask 077
    touch "$state/packages"
  fi
  space
  if [[ ! -e $state/access ]]; then
    mkdir "$work/state"
    tar xzf "$work/state.tgz" -C "$work/state" --no-same-owner
    umask 022
    source "$work/restore-state.sh"
    umask 077
    cd "$work"
    touch "$state/access"
  fi
  if [[ ! -e $state/database ]]; then
    mkdir "$work/db"
    tar xzf "$work/database.tgz" -C "$work/db" --no-same-owner
    chmod 711 "$work"
    chown postgres "$work/db" "$work/db/"*
    chmod 700 "$work/db"
    chmod 644 "$work/reader.sql" "$work/load.sh"
    database_identity() {
      runuser -u postgres -- psql -XAtq -v ON_ERROR_STOP=1 -d postgres -c \
        "select system_identifier::text || ':' || d.oid::text from pg_control_system(), pg_database d where datname='$db'"
    }
    create_database() { runuser -u postgres -- createdb "$db"; }
    prepare_database || { echo E_NOT_CLEAN >&2; exit 1; }
    runuser -u postgres -- env CLEAN_ONLY=1 PGDATABASE="$db" READER="$work/reader.sql" bash "$work/load.sh" "$work/db"
    touch "$state/database"
  fi
  if [[ ! -e $state/units ]]; then
    umask 022
    bash "$work/monitor-user.sh"
    for f in "$bank" "$sync.service" "$sync.timer" "$backup.service" "$backup.timer" buhguy-monitor.service buhguy-monitor.timer; do
      install -m644 "$work/$f" "/etc/systemd/system/$f"
    done
    for f in "$sync.service" "$backup.service"; do
      install -D -m644 "$work/$f.d.conf" "/etc/systemd/system/$f.d/90-recovery.conf"
    done
    install -m644 "$work/backup.sh" /usr/local/lib/buhguy/
    install -m644 "$work/check.py" /usr/local/lib/buhguy-monitor/
    systemctl daemon-reload
    touch "$state/units"
    umask 077
  fi
elif [[ $operation = deploy ]]; then
  if ! deploy_phase; then
    echo E_NOT_READY >&2
    exit 1
  fi
  test -L "$root/current"
  test -s /etc/finance-receipt-collector/clean-start.env
  if [[ $verify_phase == bootstrap ]]; then
    for unit in "$sync.timer" "$sync.service" "$backup.timer" "$backup.service"; do
      [[ $(systemctl show -p ActiveState --value "$unit") =~ ^(inactive|failed)$ ]]
    done
  fi
else exit 1; fi
cd "$work"
old=$(readlink "$root/current" || true)
if [[ $operation == deploy ]]; then
  check_update || { echo E_UPDATE_CHECKPOINT >&2; exit 1; }
fi
if [[ $old == "$sha" ]]; then
  test "$(sha256sum "$root/current/release-manifest.json"|cut -d' ' -f1)" = "$manifest"
else
  bash select.sh "$root" "$sha" "$manifest" publish "$work/release.tgz"
fi
sql -c 'select filename from schema_migrations order by filename' > applied
find "$root/$sha/db/migrations" -name '*.sql' -printf '%f\n' | LC_ALL=C sort > expected
test -z "$(comm -23 applied expected)"
pending=$(comm -13 applied expected)
case "$pending" in
  '') runner='';;
  028_prepayment_bank_funding.sql) runner=migrate-prod-prepayment-028.mjs;;
  027_bank_only_purchase_runtime_privileges.sql) runner=migrate-prod-bank-only-027.mjs;;
  *) echo E_MIGRATION >&2; exit 1;;
esac
if [[ $operation = deploy && $old == "$sha" && ! -e $state/updating ]]; then
  test -z "$pending"
  source "$work/verify.sh"
  exit 0
fi
if [[ $operation = deploy ]]; then
  if [[ ! -f $state/updating ]]; then
    printf '%s %s\n' "$old" "$sha" > "$state/updating.tmp"
    mv "$state/updating.tmp" "$state/updating"
  fi
  systemctl stop "$sync.timer" "$backup.timer"
  for i in {1..60}; do
    if ! systemctl is-active --quiet "$sync.service" "$backup.service"; then break; fi
    sleep 5
  done
  for unit in "$sync.service" "$backup.service"; do
    [[ $(systemctl show -p ActiveState --value "$unit") =~ ^(inactive|failed)$ ]]
  done
  systemctl stop "$bank"
fi
if [[ $operation == deploy || $old != "$sha" || ! -f $state/started-$sha ]]; then
  for unit in "$sync.service" "$backup.service" "$bank"; do
    [[ $(systemctl show -p ActiveState --value "$unit") =~ ^(inactive|failed)$ ]]
  done
  if pgrep -x node >/dev/null; then echo E_WRITER >&2; exit 1; fi
  test "$(sql -c "select count(*) from pg_stat_activity where datname=current_database() and backend_type='client backend' and pid<>pg_backend_pid()")" = 0
  if [[ -n "$runner" ]]; then
    touch "$state/migrated-$sha"
    runuser -u postgres -- env PGHOST=/var/run/postgresql PGDATABASE="$db" node "$root/$sha/scripts/$runner"
  fi
  sql -c 'select filename from schema_migrations order by filename' | cmp -s - expected
  if [[ $old != "$sha" ]]; then
    bash select.sh "$root" "$sha" "$manifest" activate
  else
    node "$root/current/deploy/runtime-release.mjs" verify --release-dir "$root/$sha" --sha "$sha" --manifest-sha256 "$manifest"
  fi
  if [[ $operation = rebuild && ! -e $state/boundary ]]; then
    test ! -f /etc/finance-receipt-collector/clean-start.env
    bash clean-start.sh
    touch "$state/boundary"
  fi
  if ! systemctl enable --now "$bank" || ! health; then
    systemctl stop "$bank"
    if can_rollback; then
      bash select.sh "$root" "$previous" "$(sha256sum "$root/$previous/release-manifest.json" | cut -d' ' -f1)" rollback
      systemctl start "$bank"
      health
      if [[ $verify_phase = operational ]]; then systemctl start "$sync.timer" "$backup.timer"; fi
      mv "$state/updating" "$state/rolled-back-$sha"
    fi
    echo E_HEALTH >&2
    exit 1
  fi
  touch "$state/started-$sha"
fi
health
if [[ $operation = deploy && ${verify_phase:-operational} = bootstrap ]]; then
  source "$work/verify.sh"
  finish_update
  exit 0
fi
if [[ $operation = rebuild ]]; then
  verify_phase=bootstrap
  source "$work/verify.sh"
  touch "$state/bootstrap-complete"
  exit 0
fi
test "$verify_phase" = operational
umask 022
install -d /etc/systemd/system/buhguy-monitor.service.d
printf '[Service]\nEnvironment=MAINTENANCE=\n' >/etc/systemd/system/buhguy-monitor.service.d/live.conf
systemctl daemon-reload
systemctl enable --now "$sync.timer" "$backup.timer" buhguy-monitor.timer
systemctl start buhguy-monitor.service
source "$work/verify.sh"
finish_update
