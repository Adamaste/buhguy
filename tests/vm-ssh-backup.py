#!/usr/bin/env python3
"""Exercise capture and deploy solely on the pinned synthetic QEMU VM."""
import importlib.util
import argparse
import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

repo = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('vm_rebuild', repo / 'tests/vm-rebuild.py')
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
ops = vm.ops
machine = 'dd14c58da38d4c4c80d034fbe1e309fb'
trial = repo.parent / ('buhguy-vm-test-' + machine)
meta = json.loads((trial/'checkpoint.json').read_text())
raw = (trial/'archive.tar').read_bytes()
initial = (trial/'release.tar.gz').read_bytes()
ops.require(meta['machine']==machine and meta['archive']==ops.digest(raw) and
            meta['release']==ops.digest(initial) and ops.validate(raw)['source']=='SYNTHETIC-ONLY',
            'synthetic checkpoint mismatch')
ops.c.update(host='localhost',domain='localhost')
ops.vault=trial/'offsite'
os.environ.pop('BUHGUY_KEY_FILE',None)
def guest(script):
    preflight = """
set -eu
test "$(cat /etc/machine-id)" = %s
test "$(cat /var/lib/buhguy-recovery/approved)" = %s
test -f /var/lib/buhguy-recovery/bootstrap-complete
test ! -e /var/lib/buhguy-recovery/complete
test "$(systemctl show receipt-collector-sync.timer -p ActiveState --value)" = inactive
test "$(systemctl show receipt-collector-sync.service -p ActiveState --value)" = inactive
test "$(systemctl show receipt-collector-pg-backup.timer -p ActiveState --value)" = inactive
grep -qx 'localhost {' /etc/caddy/Caddyfile
grep -Fqx '[]' /etc/finance-receipt-collector/fns-sources.json
""" % (machine,shlex.quote(meta['sha']+' '+meta['archive']))
    if script is None:
        return preflight
    return original(vm.ssh+[preflight+script],'test VM',timeout=300)

original = ops.run
def run(cmd, label, data=None, timeout=600):
    if cmd[0] == 'ssh':
        if cmd[-2] != 'localhost': raise RuntimeError('non-test destination')
        return original(vm.ssh + [guest(None)+cmd[-1]],label,data,timeout)
    return original(cmd,label,data,timeout)
ops.run = run
def inventory():
    return guest("""
flock -n /run/lock/buhguy-maintenance.lock true
cd /etc/finance-receipt-collector
sha256sum clean-start.env receipt-collector.env fns-sources.json /etc/caddy/Caddyfile
runuser -u postgres -- psql -XAtq -v ON_ERROR_STOP=1 -d finance_receipt_collector <<'SQL'
select md5(string_agg(to_jsonb(d)::text,',' order by id)) from bank_device_credentials d;
select (select count(*) from receipts),(select count(*) from bank_event_observations),
(select count(*) from bank_transactions),(select count(*) from ledger_entries),
(select count(*) from bank_device_credentials where enabled and revoked_at is null);
SQL
""")

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--deploy',help='exact local draft SHA or original VM SHA')
    parser.add_argument('--interrupt',action='store_true',help='stop once before draining services')
    args=parser.parse_args()
    before=inventory()
    ops.require(before.strip().endswith(b'\n0|0|0|0|2'),'test data mismatch')
    if args.deploy:
        sha=args.deploy
        if sha==meta['sha']:
            release=(initial,meta['manifest'])
        else:
            ops.require(sha==ops.git('rev-parse','HEAD'),'not local HEAD')
            release=ops.build(sha)
        if args.interrupt:
            previous=guest('test ! -e /var/lib/buhguy-recovery/updating; readlink /opt/accountant/releases/current').decode().strip()
            ops.require(previous!=sha,'use a new target for interruption')
            # Test-only breakpoint in the child shell. Never synthesize a state file
            # or patch the installed scripts. The normal host script writes updating.
            def interrupt(cmd,label,data=None,timeout=600):
                ops.require(cmd[0]=='ssh' and label=='deploy','expected deploy')
                setup="""cat > pause <<'EOF'
trap 'if [[ $BASH_COMMAND == "systemctl stop "* && -f $state/updating ]]; then exit 75; fi' DEBUG
EOF
BASH_ENV=$PWD/pause bash host.sh"""
                shell=shlex.split(cmd[-1])
                ops.require(shell[:2]==['bash','-c'] and shell[2].endswith('bash host.sh'),'unexpected bootstrap')
                wrapper=shlex.join(shell[:2]+[shell[2].removesuffix('bash host.sh')+setup])
                return run(cmd[:-1]+[wrapper],label,data,timeout)
            ops.run=interrupt
            try:
                ops.remote('deploy',sha,release)
            except RuntimeError as error:
                if not str(error).startswith('deploy exit=75 '): raise
            else:
                raise RuntimeError('interruption not reached')
            finally:
                ops.run=run
            guest('test "$(cat /var/lib/buhguy-recovery/updating)" = '+shlex.quote(previous+' '+sha)+
                  ' && test "$(readlink /opt/accountant/releases/current)" = '+shlex.quote(previous))
            print('INTERRUPTION_CHECKPOINT_OK')
        result=ops.remote('deploy',sha,release)
        ops.require(result.strip()==b'BOOTSTRAP_VERIFY_OK NEEDS_EXTERNAL_VALIDATION','wrong phase')
        guest('test "$(readlink /opt/accountant/releases/current)" = '+shlex.quote(sha)+
              ' && test ! -e /var/lib/buhguy-recovery/updating')
    else:
        if not ops.vault.exists():
            ops.vault.mkdir(mode=0o700)
            if os.name=='nt':
                user=subprocess.check_output(['whoami','/user','/fo','csv','/nh'],text=True).split('"')[-2]
                original(['icacls',str(ops.vault),'/inheritance:r','/grant:r','*'+user+':(OI)(CI)F'],'private VM test vault')
        ops.storage()
        guest("""
cd /var/backups/receipt-collector/postgres
if ! compgen -G 'finance-*.dump' >/dev/null; then systemctl start receipt-collector-pg-backup.service; fi
""")
        target=ops.backup(False)
        ops.collect()
        check=ops.cipher().decrypt(target.read_bytes())
        ops.require(ops.validate(check)['counts']==[0,0,0,2],'minimal data mismatch')
        digest=guest("""
cd /var/backups/receipt-collector/postgres
set -- finance-*.dump
test "$#" = 1
sha256sum -c --status "$1.offhost"
sha256sum "$1"
""").decode().split()[0]
        copy=next(ops.vault.glob('*.dump-'+digest+'.encrypted'))
        ops.require(ops.digest(ops.cipher().decrypt(copy.read_bytes()))==digest,'external dump mismatch')
    ops.require(inventory()==before,'VM state changed')
    print(('DEPLOY' if args.deploy else 'SSH_BACKUP')+'_PASS configuration unchanged, two devices, empty history')

if __name__=='__main__':
    main()
