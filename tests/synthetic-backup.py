#!/usr/bin/env python3
"""Generate and validate a non-production archive without reading user backups."""
import io
import json
import os
import sys
import tarfile
from pathlib import Path
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

repo = Path(__file__).resolve().parents[1]
os.environ['BUHGUY_CONFIG'] = str(repo / 'deploy/clean/config.json')
sys.path.insert(0, str(repo / 'deploy/clean'))
import ops

def generate():
    ops.c['minimumReceipts'] = 0
    ops.c['minimumItems'] = 0
    cmd = ['docker','run','--rm','-i','--network','none','--read-only','--user','postgres',
           '--tmpfs','/sandbox:rw,mode=0700,uid=999,gid=999,size=500m',
           '--mount',f'type=bind,src={repo},dst=/repo,readonly',
           '--entrypoint','bash',ops.c['pg'],'/repo/tests/synthetic-db.sh']
    db = ops.run(cmd, 'synthetic database', (' '.join(ops.c['tables'])+'\n').encode())
    private = Ed25519PrivateKey.generate()
    key = private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH, serialization.NoEncryption())
    pub = private.public_key().public_bytes(serialization.Encoding.OpenSSH, serialization.PublicFormat.OpenSSH)
    files = {
      'etc/caddy/Caddyfile': b'localhost {\n tls internal\n reverse_proxy 127.0.0.1:8787\n}\n',
      # The Linux and SQL usernames differ. Use the existing synthetic role
      # over loopback SCRAM, never weaken peer authentication in pg_hba.conf.
      'etc/finance-receipt-collector/receipt-collector.env': b'PGHOST=127.0.0.1\nPGDATABASE=finance_receipt_collector\nPGUSER=receipt_collector\nPGPASSWORD=synthetic-only-receipt\n',
      'etc/finance-receipt-collector/fns-sources.json': b'[]',
      'etc/finance-receipt-collector/matched-purchase-auto-v2.env': b'# synthetic\n',
      'etc/finance-receipt-collector/bank-only-purchase.env': b'# synthetic\n',
      'etc/ssh/ssh_host_ed25519_key': key,
      'etc/ssh/ssh_host_ed25519_key.pub': pub,
      'etc/ssh/sshd_config.d/90-blazesql.conf': b'# synthetic\n',
      'root/.ssh/authorized_keys': pub,
      'home/blazesql/.ssh/authorized_keys': pub,
      'home/fnslogin/.ssh/authorized_keys': pub,
      'home/fnslogin/profile-1/Local State': b'{}',
      'home/fnslogin/profile-2/Local State': b'{}',
      'var/lib/finance-receipt-collector/session.json': b'{"deviceId":"synthetic-only","accessToken":"synthetic-only"}',
      'var/lib/caddy/.local/share/caddy/synthetic': b'synthetic',
      'opt/accountant/receipt-collector/.receipt-collector/session.json': b'{"deviceId":"synthetic-only"}',
    }
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as tar:
        for name, value in files.items():
            item = tarfile.TarInfo(name); item.size = len(value); item.mode = 0o600
            tar.addfile(item, io.BytesIO(value))
    return ops.package(db, buf.getvalue(), 'SYNTHETIC-ONLY')

if __name__ == '__main__':
    output = Path(sys.argv[1])
    raw = generate()
    ops.validate(raw)
    assert b'ROUNDTRIP_OK' in ops.sandbox('sandbox.sh', raw)
    projected = ops.for_rebuild(raw)
    assert b'ROUNDTRIP_OK' in ops.sandbox('sandbox.sh', projected, clean_only=True)
    damaged = bytearray(raw); damaged[len(damaged)//2] ^= 1
    try:
        ops.validate(bytes(damaged))
    except Exception:
        pass
    else:
        raise RuntimeError('corruption accepted')
    with output.open('xb') as f: f.write(raw)
    print('PASS synthetic archive', ops.digest(raw))
