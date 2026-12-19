"""Rehearse loss of DPAPI using an ephemeral secret and the synthetic SSH backup only."""
import importlib.util
import secrets
import shlex
from pathlib import Path

spec=importlib.util.spec_from_file_location('vm_backup',Path(__file__).with_name('vm-ssh-backup.py'))
test=importlib.util.module_from_spec(spec)
spec.loader.exec_module(test)
ops=test.ops
from portable import lock,request

ops.storage()
source=max(ops.vault.glob('clean-*.bg'))
raw=ops.cipher().decrypt(source.read_bytes())
metadata=ops.validate(raw)
ops.require(metadata['source']=='live:localhost' and metadata['counts']==[0,0,0,2],'synthetic only')
secret=secrets.token_urlsafe(24).encode()
sealed=lock(raw,secret)
# Never transmit the primary key, DPAPI files or a user archive.
# Only a one-shot synthetic key goes down the pinned SSH stdin.
script=(ops.kit/'portable.py').read_text(encoding='utf-8')
cmd=test.vm.ssh+[test.guest(None)+'ulimit -c 0; python3 -IB -c '+shlex.quote(script)]
recovered=test.original(cmd,'Ubuntu independent portable restore',request(secret,sealed))
ops.require(recovered==raw,'independent decryption failed')
ops.require(ops.sandbox('sandbox.sh',recovered,version=metadata['postgres']).splitlines()[-1:]==[b'ROUNDTRIP_OK'],'restore')
print('PORTABLE_PASS Ubuntu without DPAPI, actual restore, ephemeral synthetic key')
