"""Generate actual 18.6/18.7 custom dumps on tmpfs; no access to a production database."""
import os
import sys
from pathlib import Path

repo=Path(__file__).resolve().parents[1]
os.environ['BUHGUY_CONFIG']=str(repo/'deploy/clean/config.json')
sys.path.insert(0,str(repo/'deploy/clean'))
import ops

for version in (180006,180007):
    image=ops.restore_image(version)
    cmd=['docker','run','--rm','--pull=never','-i','--network','none','--read-only',
         '--log-driver','none','--user','postgres','--tmpfs','/sandbox:rw,mode=0700,uid=999,gid=999,size=500m']
    for path in ('tests/synthetic-db.sh','deploy/clean','db','scripts/apply-bank-ingestion-grants.sql'):
        cmd += ['--mount',f'type=bind,src={repo/path},dst=/repo/{path},readonly']
    cmd += ['--entrypoint','bash',image,'-ec',
            'bash /repo/tests/synthetic-db.sh >/dev/null; pg_dump -h /sandbox -Fc -O -x finance_receipt_collector']
    dump=ops.run(cmd,'synthetic dump',(' '.join(ops.c['tables'])+'\n').encode())
    actual=ops.dump_version(dump)
    ops.require(actual==version,'server/client header mismatch')
    ops.require(ops.sandbox('full.sh',dump,version=actual).strip()==b'FULL_OK','full restore')
    try:
        ops.sandbox('full.sh',dump[:len(dump)//2],version=actual)
    except RuntimeError as error:
        ops.require(str(error).startswith('full.sh exit=1 '),'unexpected Docker failure')
    else:
        raise RuntimeError('truncated archive accepted')
    print('PASS full dump, restore and truncation rejection',version)
