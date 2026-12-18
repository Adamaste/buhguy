#!/usr/bin/env python3
"""Exercise the normal capture path solely on the known synthetic QEMU VM."""
import importlib.util
import io
import sys
from pathlib import Path

repo = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('vm_rebuild', repo / 'tests/vm-rebuild.py')
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
ops = vm.ops
machine = 'dd14c58da38d4c4c80d034fbe1e309fb'
if vm.command(vm.ssh + ['cat /etc/machine-id']).decode().strip() != machine:
    raise RuntimeError('unexpected machine')
ops.c.update(host='localhost',domain='localhost',minimumReceipts=0,minimumItems=0,pg='postgres:18.7')
original = ops.run
def run(cmd, label, data=None, timeout=600):
    if cmd[0] == 'ssh':
        if cmd[-2] != 'localhost': raise RuntimeError('non-test destination')
        return vm.command(vm.ssh + [cmd[-1]], data)
    return original(cmd,label,data,timeout)
ops.run = run
files = ops.unpack(ops.remote('capture'), ['database.tgz','state.tgz'])
state = ops.filtered([(io.BytesIO(files['state.tgz']), '')])
raw = ops.package(files['database.tgz'], state, 'SYNTHETIC-SSH')
assert ops.validate(raw)['counts'] == [0,0,0,2]
assert b'ROUNDTRIP_OK' in ops.sandbox('sandbox.sh',raw)
print('SSH_BACKUP_PASS')
