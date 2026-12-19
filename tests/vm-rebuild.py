#!/usr/bin/env python3
"""Run the actual rebuild against the local QEMU test VM only."""
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path

repo = Path(__file__).resolve().parents[1]
os.environ['BUHGUY_CONFIG'] = str(repo / 'deploy/clean/config.json')
sys.path.insert(0, str(repo / 'deploy/clean'))
import ops

spec = importlib.util.spec_from_file_location('synthetic_backup', repo / 'tests/synthetic-backup.py')
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)

# This route is hard-coded to the local QEMU forward and its independently
# generated host key. It cannot resolve an SSH alias or contact production.
ssh = ['docker','exec','-i','bgvm1216','ssh','-T','-i','/tmp/client',
       '-o','BatchMode=yes','-o','UserKnownHostsFile=/tmp/known-clean',
       '-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes',
       '-p','2224','root@localhost']
def command(args, data=None):
    result = subprocess.run(args, input=data, capture_output=True, timeout=3600)
    if result.returncode:
        raise RuntimeError('local VM command failed: ' + str(result.returncode) + ' ' + result.stderr.decode(errors='replace')[-1000:])
    return result.stdout

def main():
    if len(sys.argv) != 3 or not re.fullmatch('[a-f0-9]{40}', sys.argv[1]) or not re.fullmatch('[a-f0-9]{32}', sys.argv[2]):
        raise RuntimeError('provide the full draft commit SHA and test machine ID')
    sha, expected_machine = sys.argv[1:]
    if ops.git('rev-parse','HEAD') != sha:
        raise RuntimeError('draft SHA must match the checkout')
    info = command(ssh + ['cat /etc/machine-id']).decode().strip()
    if info != expected_machine:
        raise RuntimeError('unexpected machine identity')
    trial = repo.parent / ('buhguy-vm-test-' + info)
    if not trial.exists():
        command(ssh + ["test ! -e /var/lib/postgresql && test ! -e /opt/accountant && test ! -e /etc/finance-receipt-collector"])
        trial.mkdir(mode=0o700)
        raw = fixture.generate()
        release = ops.build(sha)
        (trial / 'archive.tar').write_bytes(raw)
        (trial / 'release.tar.gz').write_bytes(release[0])
        (trial / 'checkpoint.json').write_text(json.dumps({'sha': sha, 'machine': info, 'archive': ops.digest(raw), 'release': ops.digest(release[0]), 'manifest': release[1]}))
    else:
        meta = json.loads((trial / 'checkpoint.json').read_text())
        raw = (trial / 'archive.tar').read_bytes()
        release = ((trial / 'release.tar.gz').read_bytes(), meta['manifest'])
        if meta['sha'] != sha or meta['machine'] != info or meta['archive'] != ops.digest(raw) or meta['release'] != ops.digest(release[0]):
            raise RuntimeError('local test checkpoint mismatch')
        expected = sha + ' ' + ops.digest(raw)
        command(ssh + ['test "$(cat /var/lib/buhguy-recovery/approved)" = ' + __import__('shlex').quote(expected)])
    if ops.validate(raw)['source'] != 'SYNTHETIC-ONLY':
        raise RuntimeError('synthetic archive required')
    ops.c.update(host='localhost',domain='localhost',minimumReceipts=0,minimumItems=0)
    real_run = ops.run
    def vm_run(cmd, label, data=None, timeout=600):
        if cmd[0] == 'ssh':
            if cmd[-2] != 'localhost':
                raise RuntimeError('non-test destination refused')
            return command(ssh + [cmd[-1]], data)
        return real_run(cmd,label,data,timeout)
    ops.run = vm_run
    ops.remote('rebuild', sha, release, raw, info)

if __name__ == '__main__':
    main()
