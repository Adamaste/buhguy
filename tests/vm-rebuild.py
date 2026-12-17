#!/usr/bin/env python3
"""Run the actual rebuild against the local QEMU test VM only."""
import importlib.util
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
       '-p','2223','root@localhost']
def command(args, data=None):
    result = subprocess.run(args, input=data, capture_output=True, timeout=3600)
    if result.returncode:
        raise RuntimeError('local VM command failed: ' + str(result.returncode) + ' ' + result.stderr.decode(errors='replace')[-1000:])
    return result.stdout

def main():
    if len(sys.argv) != 2 or not re.fullmatch('[a-f0-9]{40}', sys.argv[1]):
        raise RuntimeError('provide the full draft commit SHA')
    sha = sys.argv[1]
    if ops.git('rev-parse','HEAD') != sha:
        raise RuntimeError('draft SHA must match the checkout')
    info = command(ssh + ["test ! -e /var/lib/postgresql && test ! -e /opt/accountant && test ! -e /etc/finance-receipt-collector && cat /etc/machine-id"]).decode().strip()
    if info != '45f74186666b4ca8b37523707fb2c74e':
        raise RuntimeError('unexpected machine identity')
    raw = fixture.generate()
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
    release = ops.build(sha)
    ops.remote('rebuild', sha, release, raw, info)

if __name__ == '__main__':
    main()
