"""External controller. No secret values in argv, stdout or exceptions."""
import argparse, datetime, hashlib, io, json, os, re, secrets, shutil, subprocess, sys, tarfile
from pathlib import Path, PurePosixPath
from cryptography.fernet import Fernet, InvalidToken

kit = Path(__file__).resolve().parent
repo = kit.parents[1]
config = Path(os.getenv('BUHGUY_CONFIG',kit/'config.local.json'))
if not config.is_file(): sys.exit('NEEDS_USER_ACTION config.local.json')
c = json.loads(config.read_text())
c['roots'] += ['home/fnslogin/'+i+'/' for i in c['profiles']]
vault = Path(c['vault'])
reader = repo/'db/analytics/010_chatgpt_accounting_semantic_layer.sql'
def require(ok, label):
    if not ok:
        raise RuntimeError(label)
def digest(b):
    return hashlib.sha256(b).hexdigest()
def run(cmd, label, data=None, timeout=600):
    r = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout, cwd=repo)
    if r.returncode:
        # Never forward a server error, dump fragment, token or SQL.
        markers = [s for s in ('role-policy','source-start-failed','schema','data','indexes',
                   'RESTORE_OK','ROUNDTRIP_OK','CHECKPOINT','FAILED_STAGE','E_NO_SPACE',
                   'E_NOT_CLEAN','E_MIGRATION','E_UNTRUSTED','E_WRITER','E_SERVICE',
                   'E_RELEASE','E_HEALTH','E_CONFIG','E_SYNC','E_ARCHIVE','E_COUNT',
                   'E_RUNTIME_DB','E_NOT_READY','E_UPDATE_CHECKPOINT')
                   if s.encode() in r.stderr.splitlines()+r.stdout.splitlines()]
        markers.extend(re.findall(r'\b(?:EACCES|ENOENT|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|SchemaMigrationRequiredError|ECONNREFUSED|ERR_ASSERTION)\b',r.stderr.decode(errors='ignore')))
        markers.extend(re.findall(r'ERROR: +[0-9A-Z]{5}\b',r.stderr.decode(errors='ignore')))
        markers.extend(re.findall(r'^FAILED_STAGE_[0-9]+$', r.stderr.decode(errors='ignore'),re.M))
        raise RuntimeError(label+' exit='+str(r.returncode)+' '+','.join(markers))
    return r.stdout
def storage():
    require(vault.is_dir() and not vault.is_symlink() and shutil.disk_usage(vault).free>2**30,'vault unavailable')
    if os.name=='nt':
        import win32api,win32security as w
        require(not vault.stat().st_file_attributes & 1024,'vault junction')
        me=w.GetTokenInformation(w.OpenProcessToken(win32api.GetCurrentProcess(),8),w.TokenUser)[0]
        sd=w.GetFileSecurity(str(vault),w.DACL_SECURITY_INFORMATION|w.OWNER_SECURITY_INFORMATION)
        acl=sd.GetSecurityDescriptorDacl()
        require(sd.GetSecurityDescriptorOwner()==me and acl and acl.GetAceCount(),'ACL missing')
        for i in range(acl.GetAceCount()):
            ace=acl.GetAce(i)
            require(ace[0][0]==0 and (ace[-1]==me or w.ConvertSidToStringSid(ace[-1])=='S-1-5-18'),'vault access too broad')
    else:
        require(vault.stat().st_uid==os.getuid() and not vault.stat().st_mode & 0o077,'vault permissions')
def cipher(create=False):
    keyfile=os.getenv('BUHGUY_KEY_FILE')
    if keyfile:
        p=Path(keyfile).resolve()
        require(not p.is_relative_to(repo) and not p.is_relative_to(vault),'key location')
        return Fernet(p.read_bytes().strip())
    require(os.name=='nt','external key required')
    import win32crypt
    p=vault/'recovery.dpapi'
    require(not p.is_symlink() and (p.exists() or not any(vault.glob('*.bg'))),'protected key missing')
    if create and not p.exists():
        with p.open('xb') as f:
            f.write(win32crypt.CryptProtectData(Fernet.generate_key(),None,None,None,None,1))
    require(p.is_file(),'DPAPI key missing')
    return Fernet(win32crypt.CryptUnprotectData(p.read_bytes(),None,None,None,1)[1])
def sandbox(script, data=None, cold=False, clean_only=False, version=None):
    if version is None:
        version = configured_version()
    image = restore_image(version)
    cmd=['docker','run','--rm','--pull=never','-i','--network','none','--read-only','--log-driver','none',
         '-e',f'EXPECTED_PG={version}',
         '--ulimit','core=0','--user','postgres','--tmpfs','/sandbox:rw,mode=0700,uid=999,gid=999,size=2500m',
         '--tmpfs','/tmp:rw,size=32m','--mount',f'type=bind,src={kit},dst=/kit,readonly',
         '--mount',f'type=bind,src={reader},dst=/reader.sql,readonly']
    if cold:
        cmd+=['--mount',f"type=bind,src={Path(c['cold'])/'cluster.tar.gz'},dst=/source/cluster.tar.gz,readonly"]
    if clean_only:
        cmd += ['-e', 'CLEAN_ONLY=1']
    return run(cmd+['--entrypoint','bash',image,'/kit/'+script],script,data)
def archive(parts):
    b=io.BytesIO()
    with tarfile.open(fileobj=b,mode='w') as t:
        for name,value in parts.items():
            m=tarfile.TarInfo(name)
            m.size=len(value)
            m.mode=0o600
            t.addfile(m,io.BytesIO(value))
    return b.getvalue()
def unpack(data, expected):
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        members=t.getmembers()
        require(len(members)==len(expected) and all(m.isfile() for m in members)
                and {m.name for m in members}==set(expected),'archive member list')
        return {m.name:t.extractfile(m).read() for m in members}
def allowed_state_path(n):
    path=PurePosixPath(n)
    if (path.is_absolute() or '..' in path.parts or path.as_posix()!=n or
            '\\' in n or any(ord(ch)<32 for ch in n)):
        return False
    if not any(n.startswith(root) if root.endswith('/') else n==root for root in c['roots']):
        return False
    if any(p in c['exclude'] for p in path.parts) or re.search(r'\.bak|\.pre-|\.log(\.\d+)?$|\.dump$|\.old$|\.tmp$',n):
        return False
    if n.startswith('etc/finance-receipt-collector/'):
        return path.parent==PurePosixPath('etc/finance-receipt-collector') and path.name in c['envFiles'] and path.name!='clean-start.env'
    if n.startswith('etc/ssh/'):
        return bool(re.fullmatch(r'etc/ssh/(ssh_host_\w+_key(\.pub)?|sshd_config(\.d/[\w.-]+\.conf)?)',n))
    return not n.endswith('/clean-start.env')

def validate_state(blob):
    # Validate the inner archive before either GNU tar or a privileged host sees it.
    names=set()
    nonempty=set()
    with tarfile.open(fileobj=io.BytesIO(blob),mode='r:gz') as t:
        for item in t:
            n=item.name
            require(item.type in (tarfile.REGTYPE,tarfile.AREGTYPE) and not item.issparse()
                    and not item.mode & 0o7000 and allowed_state_path(n) and n not in names,
                    'unsafe recovery state')
            names.add(n)
            if item.size>0: nonempty.add(n)
        require(not any(str(p) in names for n in names for p in PurePosixPath(n).parents),
                'conflicting state paths')
        profiles={'home/fnslogin/'+p+'/Local State' for p in c['profiles']}
        require(len(profiles)==2 and profiles<=nonempty and set(c['required'])<=nonempty
                and any(n.startswith('var/lib/finance-receipt-collector/') and n.endswith('/session.json')
                        for n in nonempty),'incomplete state')
        sources=json.load(t.extractfile('etc/finance-receipt-collector/fns-sources.json'))
        require(isinstance(sources,list),'invalid source configuration')
        for source in sources:
            if source.get('enabled',True) is False: continue
            directory=PurePosixPath(source['sessionDir'])
            require(directory.is_absolute() and '..' not in directory.parts and
                    directory.is_relative_to('/opt/accountant/receipt-collector/.receipt-collector'),
                    'session outside writable sync directory')
            name=str(directory.relative_to('/')/'session.json')
            require(name in nonempty,'missing active session')
            session=json.load(t.extractfile(name))
            require(session.get('deviceId') and (session.get('refreshToken') or session.get('accessToken')),
                    'incomplete active session')

def filtered(sources):
    b=io.BytesIO()
    names=set()
    with tarfile.open(fileobj=b,mode='w:gz',compresslevel=2) as out:
        for source,prefix in sources:
            with tarfile.open(fileobj=source,mode='r:*') as t:
                for m in t:
                    n=prefix+m.name
                    path=PurePosixPath(n)
                    require(not path.is_absolute() and '..' not in path.parts,'unsafe archive')
                    if not m.isfile() or not allowed_state_path(n): continue
                    require(n not in names,'duplicate file')
                    names.add(n)
                    f=t.extractfile(m)
                    m.name=n
                    m.pax_headers={}
                    m.mode &= 0o777
                    out.addfile(m,f)
    require(set(c['required'])<=names and any(n.endswith('/session.json') for n in names)
            and all('home/fnslogin/'+p+'/Local State' in names for p in c['profiles']),'incomplete state')
    return b.getvalue()
def git(*args):
    return run(['git',*args],'git').decode().strip()
def package(db,state,source,*,bootstrap=False):
    parts=unpack(db,['pre.sql','post.sql','data.sql','roles.sql','grants.sql','counts','version','rows'])
    counts=list(map(int,parts['counts'].split(b'|')))
    empty_bootstrap = bootstrap and counts[:3]==[0,0,0]
    require(len(counts)==4 and counts[3]==c['devices'] and (empty_bootstrap or
            (counts[0]==counts[1]>=c['minimumReceipts'] and counts[2]>=c['minimumItems'])),'counts')
    require(all(parts.values()),'empty database component')
    payload={'database.tgz':db,'state.tgz':state}
    meta=dict(format=1,created=datetime.datetime.now(datetime.timezone.utc).isoformat(),source=source,
              controller=git('rev-parse','HEAD'),postgres=int(parts['version']),counts=counts,
              hashes={k:digest(v) for k,v in payload.items()})
    payload['manifest.json']=json.dumps(meta,sort_keys=True).encode()
    payload['SHA256SUMS']=''.join(digest(v)+'  '+k+'\n' for k,v in payload.items()).encode()
    return archive(payload)
def for_rebuild(raw):
    from clean_db import rebuild_database
    validate(raw)
    files=unpack(raw,['database.tgz','state.tgz','manifest.json','SHA256SUMS'])
    db=rebuild_database(files['database.tgz'])
    with tarfile.open(fileobj=io.BytesIO(db)) as t:
        require(t.extractfile('counts').read().strip()==b'0|0|0|2','projection')
    return archive({'database.tgz':db,'state.tgz':files['state.tgz'],'SHA256SUMS':(digest(db)+'  database.tgz\n'+digest(files['state.tgz'])+'  state.tgz\n').encode()})

def validate(raw):
    parts=unpack(raw,['database.tgz','state.tgz','manifest.json','SHA256SUMS'])
    meta=json.loads(parts['manifest.json'])
    require(meta['format']==1 and meta['hashes']=={k:digest(parts[k]) for k in ('database.tgz','state.tgz')},'manifest')
    expected = ''.join(digest(parts[n])+'  '+n+'\n' for n in ('database.tgz','state.tgz','manifest.json'))
    require(parts['SHA256SUMS']==expected.encode(),'manifest checksums')
    db = unpack(parts['database.tgz'],['pre.sql','post.sql','data.sql','roles.sql','grants.sql','counts','version','rows'])
    require(type(meta['postgres']) is int and db['version'].strip()==str(meta['postgres']).encode(),'source version')
    require(meta['counts']==list(map(int, db['counts'].split(b'|'))),'source counts')
    validate_state(parts['state.tgz'])
    return meta
def backup(cold):
    storage()
    key=cipher(True)
    bootstrap=False
    if cold:
        p=Path(c['cold'])/'cluster.tar.gz'
        require(digest(p.read_bytes())==c['coldSha'],'cold checksum')
        db=sandbox('cold.sh',(' '.join(c['tables'])+'\n').encode(),cold=True)
        with (vault/'access-v2.tar.gz').open('rb') as a,(vault/'fns-browser-profiles.tar.gz').open('rb') as b:
            state=filtered([(a,''),(b,'home/fnslogin/')])
        source='cold:'+c['coldSha']
    else:
        capture=remote('capture')
        with tarfile.open(fileobj=io.BytesIO(capture)) as t:
            bootstrap='bootstrap' in t.getnames()
        files=unpack(capture,['database.tgz','state.tgz']+(['bootstrap'] if bootstrap else []))
        require(not bootstrap or files['bootstrap']==b'', 'invalid capture phase')
        db=files['database.tgz']
        state=filtered([(io.BytesIO(files['state.tgz']),'')])
        source='live:'+c['host']
    token=key.encrypt(package(db,state,source,bootstrap=bootstrap))
    name=datetime.datetime.now(datetime.timezone.utc).strftime('clean-%Y%m%dT%H%M%SZ')+'-'+secrets.token_hex(4)
    partial=vault/(name+'.pending')
    with partial.open('xb') as f:
        f.write(token)
        f.flush()
        os.fsync(f.fileno())
    require(digest(partial.read_bytes())==digest(token),'disk checksum')
    verify_copy(partial)
    target=partial.with_suffix('.bg')
    require(not target.exists(),'collision')
    partial.rename(target)
    print('MINIMAL RESTORE PASS',target.name,digest(token))
    return target

# Verified Docker Official Image indexes. A tag is NOT an identity.
PG_INDEX = {
    180006: '3a4264520e121176619f54ff867d12774bc81e95e7b84db58d63bccdb6144b81',
    180007: '768da55bc59463b98ff61568830df30af8bd092a37cd58b96de65ce3ceb8b2a1',
}

def configured_version():
    require(c['pg'] in ('postgres:18.6','postgres:18.7'), 'unsupported cold PostgreSQL image')
    return 180000 + int(c['pg'].split('.')[-1])

def restore_image(version):
    require(type(version) is int and version in PG_INDEX, 'unsupported PostgreSQL version')
    ref = 'postgres@sha256:' + PG_INDEX[version]
    canonical = 'docker.io/library/' + ref
    result = run(['docker','image','inspect','--format','{{json .RepoDigests}}',canonical],
                 f'missing approved PostgreSQL 18.{version-180000} image')
    digests = json.loads(result)
    require(isinstance(digests,list) and any(n in (ref,canonical) for n in digests),'untrusted PostgreSQL image')
    return canonical

def dump_version(data):
    # PG custom 1.16-0, 4-byte ints, 8-byte offsets, format CUSTOM.
    # Skip compression and seven timestamp ints. Never search dump contents
    # for free-form version strings. pg_restore independently reads the TOC.
    require(data[:11]==b'PGDMP\x01\x10\x00\x04\x08\x01','unsupported pg_dump header')
    header = io.BytesIO(data[:1024])
    header.seek(12 + 7*5)
    def field():
        length = header.read(5)
        require(len(length)==5 and length[0]==0,'invalid pg_dump length')
        size = int.from_bytes(length[1:], 'little')
        require(0 < size <= 200,'invalid pg_dump field')
        value = header.read(size)
        require(len(value)==size,'truncated pg_dump header')
        return value
    require(field()==b'finance_receipt_collector','unexpected database')
    versions = []
    for _ in range(2):
        match = re.fullmatch(rb'18\.([67])(?: \([ -~]+\))?',field())
        require(match, 'unsupported server or pg_dump version')
        versions.append(180000+int(match[1]))
    require(versions[0]==versions[1], 'server and pg_dump mismatch')
    return versions[0]

def isolated_unlock(data,secret):
    from portable import request
    return run([sys.executable,'-I','-B',str(kit/'portable.py')],'portable',request(secret,data))

def verify_copy(p,portable=False):
    if portable:
        from portable import prompt
        raw=isolated_unlock(p.read_bytes(),prompt())
    else:
        raw=cipher().decrypt(p.read_bytes())
    meta=validate(raw)
    require(sandbox('sandbox.sh',raw,version=meta['postgres']).splitlines()[-1:]==[b'ROUNDTRIP_OK'],'roundtrip')
    print('RESTORE and rotation PASS',meta['counts'],meta['postgres'])
    return raw

def build(sha):
    require(re.fullmatch('[a-f0-9]{40}',sha) and git('rev-parse',sha+'^{commit}')==sha,'invalid commit')
    objects=[sha,git('rev-parse',sha+'^{tree}')]
    objects.extend(line.split()[2] for line in git('ls-tree','-rt',sha).splitlines())
    pack=run(['git','pack-objects','--stdout'],'git pack',('\n'.join(sorted(set(objects)))+'\n').encode())
    cmd=['docker','run','--rm','-i','--log-driver','none','--tmpfs','/work:exec,size=600m']
    # The online npm build must not see config.local.json or local helper files.
    scripts=lambda name: ['--mount',f'type=bind,src={kit/name},dst=/kit/{name},readonly']
    blob=run(cmd+scripts('build.sh')+[c['node'],'bash','/kit/build.sh',sha],'linux build',pack)
    with tarfile.open(fileobj=io.BytesIO(blob)) as t:
        h=digest(t.extractfile('./release-manifest.json').read())
    check=run(cmd+scripts('repeat.sh')+scripts('select.sh')+['--network','none',c['node'],'bash','/kit/repeat.sh',sha,h],'repeat',blob)
    require(b'REPEAT_OK' in check and b'UNCHANGED' in check,'repeat release')
    print('DEPLOY sandbox PASS',sha,h)
    return blob,h


def remote(operation, sha='', release=None, raw=None, machine='', name='', checksum=''):
    import shlex
    params=dict(name=name,checksum=checksum,osversion=c['os'],operation=operation,sha=sha,root=c['releaseRoot'],db=c['db'],domain=c['domain'],
                devices=c['devices'],minitems=c['minimumItems'],minreceipts=c['minimumReceipts'],
                minfree=c['minFreeMiB'],machine=machine,snapshot=digest(raw or b''),
                manifest=release[1] if release else '')
    files={'tables':(' '.join(c['tables'])+'\n').encode(),'params':''.join(f'{k}={shlex.quote(str(v))}\n' for k,v in params.items()).encode(),
           'reader.sql':reader.read_bytes().replace(b'\r\n',b'\n'),
           'roots':('\n'.join(p.rstrip('/') for p in c['roots'])+'\n').encode()}
    scripts=('backup.sh','buhguy-monitor.service','buhguy-monitor.timer','capture.sh','check.py','clean-start.sh','export.sh','finance-bank-ingestion.service','host.sh','install.sh','load.sh','receipt-collector-pg-backup.service.d.conf','receipt-collector-sync.service.d.conf','restore-state.sh','roles.sql','runtime.sql','select.sh','verify.sh')
    scripts+=('deploy-state.sh','monitor-user.sh')
    units=('receipt-collector-sync.service','receipt-collector-sync.timer','receipt-collector-pg-backup.service','receipt-collector-pg-backup.timer')
    for p in [*(kit/n for n in scripts),*(kit.parent/'systemd'/n for n in units)]:
        require(p.is_file() and not p.is_symlink(),"missing recovery component")
        files[p.name]=p.read_bytes().replace(b'\r\n',b'\n')
    if release:
        files['release.tgz']=release[0]
    if raw is not None:
        files.update(unpack(for_rebuild(raw),['database.tgz','state.tgz','SHA256SUMS']))
    files['transport.sha256']=''.join(digest(v)+'  '+k+'\n' for k,v in files.items()).encode()
    bootstrap="""set -eu; umask 077; ulimit -c 0
test "$(id -u)" = 0
test "$(findmnt -no FSTYPE /run)" = tmpfs
w=$(mktemp -d /run/buhguy.XXXXXXXX)
trap 'case "$w" in /run/buhguy.????????) rm -rf -- "$w";; esac' EXIT
cd "$w"
tar xf - --no-same-owner --no-same-permissions
sha256sum --status -c transport.sha256
bash host.sh"""
    result=run(['ssh','-T','-oBatchMode=yes','-oStrictHostKeyChecking=yes','-oConnectTimeout=12',
                '-oClearAllForwardings=yes',c['host'],'bash -c '+shlex.quote(bootstrap)],
               operation,archive(files),timeout=3600)
    if operation in ('rebuild','deploy') and result.strip()==b'BOOTSTRAP_VERIFY_OK NEEDS_EXTERNAL_VALIDATION':
        print('PASS bootstrap; NEEDS_EXTERNAL_VALIDATION')
    elif operation not in ('capture','collect'):
        require(operation!='rebuild' and result.strip()==b'VERIFY_OK','remote verification')
        print('PASS server',operation)
    return result

def collect():
    # Full PIT-independent logical backups are separate from clean-rebuild files.
    for _ in range(3):
        data=remote('collect')
        if data==b'EMPTY\n': return
        with tarfile.open(fileobj=io.BytesIO(data)) as t:
            name=t.getnames()[0]
        require(re.fullmatch(r'finance-\d{8}T\d{6}Z\.dump',name),'invalid full backup')
        pair=unpack(data,[name,name+'.sha256'])
        h=digest(pair[name])
        require(pair[name+'.sha256'].decode().strip()==h+'  '+name,'full checksum')
        p=vault/(name+'-'+h+'.encrypted')
        key=cipher()
        if not p.exists():
            with p.open('xb') as f:
                f.write(key.encrypt(pair[name]))
                f.flush()
                os.fsync(f.fileno())
        dump=key.decrypt(p.read_bytes())
        require(digest(dump)==h,'full encrypted checksum')
        version=dump_version(dump)
        require(sandbox('full.sh',dump,version=version).strip()==b'FULL_OK','full restore')
        remote('acknowledge',name=name,checksum=h)
        print('FULL RESTORE and offsite acknowledgement PASS',version,h)
    raise RuntimeError('offsite backlog')

def negatives(p):
    data=p.read_bytes()
    for b in (data[:-96],data[:128]+b'!'+data[129:]):
        try: cipher().decrypt(b)
        except InvalidToken: continue
        raise RuntimeError('invalid ciphertext accepted')
    try: validate(archive({'database.tgz':b'test'}))
    except RuntimeError: pass
    else: raise RuntimeError('missing files accepted')
    try: Fernet(Fernet.generate_key()).decrypt(data)
    except InvalidToken: pass
    else: raise RuntimeError('incorrect key accepted')
    print('PASS reject truncation, corruption, missing state and wrong key')
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['BACKUP','DEPLOY','REBUILD','VERIFY'])
    parser.add_argument('--dry-run',action='store_true')
    parser.add_argument('--cold',action='store_true')
    parser.add_argument('--sandbox',action='store_true')
    parser.add_argument('--archive')
    parser.add_argument('--portable',action='store_true')
    parser.add_argument('--sha')
    parser.add_argument('--fresh-machine-id')
    a=parser.parse_args()
    require(c['mode']=='history-only','mode')
    require(not a.cold or a.action=='BACKUP','--cold requires BACKUP')
    storage()
    for tool in ('git','docker','ssh'):
        require(shutil.which(tool),tool+' missing')
    run(['docker','info','--format','{{.ServerVersion}}'],'docker engine')
    if a.cold:
        restore_image(configured_version())
    if a.sandbox or a.action in ('DEPLOY','REBUILD'):
        run(['docker','image','inspect',c['node']],'local Node image')
    require(c['domain']!='example.invalid' and re.fullmatch('[a-z0-9.-]+',c['domain']),'configure domain')
    require(re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9.-]+', c['host']),'invalid alias')
    require(c['db']=='finance_receipt_collector' and c['devices']==2 and c['repo']=='Adamaste/buhguy' and c['branch']=='master','unsupported configuration')
    require(all(re.fullmatch('[a-z_]+',t) for t in c['tables']) and c['tables']==json.loads((kit/'config.json').read_text())['tables'],'unsafe table selection')
    if a.action=='BACKUP' and a.portable:
        from portable import prompt,lock,unlock
        require(a.archive and re.fullmatch(r'clean-\d{8}T\d{6}Z-[a-f0-9]{8}\.bg',a.archive),'source .bg required')
        p=vault/a.archive
        target=p.with_suffix('.portable')
        require(not target.exists() and not p.is_symlink(),'use an unused destination')
        raw=cipher().decrypt(p.read_bytes())
        validate(raw)
        if a.dry_run:
            print('PASS encrypted source')
            return
        secret=prompt(True)
        sealed=lock(raw,secret)
        require(unlock(sealed,secret)==raw,'portable verification')
        with target.open('xb') as f:
            f.write(sealed)
            f.flush()
            os.fsync(f.fileno())
        require(isolated_unlock(target.read_bytes(),secret)==raw,'portable disk verification')
        print('PASS portable encryption',target.name)
        return
    if a.action=='BACKUP':
        require(not a.sandbox,'use --cold for initial offline backup')
        if a.dry_run:
            print('PASS preflight only: protected folder, commands and Docker. No export.')
            return
        backup(a.cold)
        if not a.cold: collect()
        print('BACKUP PASS')
        return
    require(not a.cold and a.archive and re.fullmatch(r'clean-\d{8}T\d{6}Z-[a-f0-9]{8}\.bg',a.archive),'specify verified --archive basename')
    p=vault/a.archive
    require((a.portable or p.is_file()) and p.resolve().parent==vault.resolve() and not p.is_symlink(),'missing archive')
    sha=a.sha or git('rev-parse','HEAD')
    require(re.fullmatch('[a-f0-9]{40}',sha),'full SHA required')
    if a.portable:
        p=p.with_suffix('.portable')
        require(p.is_file() and not p.is_symlink(),'missing portable archive')
    if a.dry_run:
        if a.portable:
            from portable import unlock,prompt
            restore_image(validate(unlock(p.read_bytes(),prompt()))['postgres'])
        else: restore_image(validate(cipher().decrypt(p.read_bytes()))['postgres'])
        print('PASS preflight only: local dependencies, encrypted manifest. No remote action.')
        return
    raw=verify_copy(p,a.portable)
    if a.sandbox:
        if not a.portable:
            negatives(p)
        else:
            print('PASS independent decryption of supplied portable file')
        release=build(sha)
        integration(raw,release,sha)
        return
    require(a.sha,'pin --sha')
    if a.action=='VERIFY':
        remote('verify',sha)
        print('NEEDS_USER_ACTION physical Android delivery and BlazeSQL client')
        return
    require(git('ls-remote','https://github.com/'+c['repo']+'.git','refs/heads/'+c['branch']).split()[0]==sha,'not current master')
    require(git('rev-parse','HEAD')==sha and not git('status','--porcelain'),'use a clean checkout of master')
    require('BANK_EVENT_START_AT' in git('show',sha+':bin/bank-ingestion-server.js'),'missing old-event guard')
    checks=json.loads(run(['gh','run','list','--repo',c['repo'],'--workflow','ci.yml','--commit',sha,'--event','push','--json','headSha,conclusion'],'GitHub CI'))
    require(checks and checks[0]['headSha']==sha and checks[0]['conclusion']=='success','CI not confirmed')
    if a.action=='REBUILD':
        require(re.fullmatch('[a-f0-9]{32}',a.fresh_machine_id or ''),'fresh OS console machine-id required')
    release=build(sha)
    integration(raw,release,sha)
    if a.action=='DEPLOY':
        backup(False)
        collect()
    remote(a.action.lower(),sha,release,raw if a.action=='REBUILD' else None,a.fresh_machine_id or '')
    print('NEEDS_USER_ACTION phone and BlazeSQL client connectivity')
def integration(raw,release,sha):
    # No host volumes with data, no network and no build context containing secrets.
    pg=restore_image(validate(raw)['postgres'])
    spec=b'FROM '+c['node'].encode()+b' AS node\nFROM '+pg.encode()+b'\nCOPY --from=node /usr/local/bin/node /usr/local/bin/node\n'
    tag='buhguy-trial:'+digest(spec)[:12]
    run(['docker','build','--network=none','-q','-t',tag,'-'],'offline image',spec)
    data=unpack(for_rebuild(raw),['database.tgz','state.tgz','SHA256SUMS'])
    data.update({'release.tgz':release[0],'sha':sha.encode(),'manifest':release[1].encode()})
    result=run(['docker','run','--rm','-i','--network','none','--read-only','--log-driver','none','--ulimit','core=0',
                '--tmpfs','/sandbox:rw,exec,size=1800m','--tmpfs','/tmp:rw,size=32m','--mount',f'type=bind,src={kit},dst=/kit,readonly',
                '--mount',f'type=bind,src={reader},dst=/reader.sql,readonly','--entrypoint','bash',tag,'/kit/combined.sh'],'app+database',archive(data))
    require(b'APP_OK' in result,'app test incomplete')
    print('PASS offline application + PostgreSQL + repeat release')
if __name__=='__main__':
    try: main()
    except (RuntimeError,FileNotFoundError,PermissionError,InvalidToken,subprocess.TimeoutExpired) as e:
        print('NEEDS_USER_ACTION' if not isinstance(e,RuntimeError) else 'FAIL', str(e) if isinstance(e,RuntimeError) else type(e).__name__)
        sys.exit(2)
    except Exception as e:
        print('FAIL',type(e).__name__)
        sys.exit(1)
