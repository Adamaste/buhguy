"""Derive a connections-only stream in RAM. Never edit the original backup."""
import io
import re
import tarfile

HISTORY = set('receipts receipt_items receipt_raw receipt_source_observations fns_source_receipt_refs fns_source_sync_state sync_state'.split())
KEEP = set('persons accounting_scopes fns_sources fns_source_person financial_accounts financial_account_person_relations bank_sources bank_source_person bank_device_credentials bank_source_provider_account_bindings bank_account_references payment_instruments payment_instrument_person_relations schema_migrations business_event_types business_graph_rules ledger_accounts'.split())

def project(data):
    out = io.BytesIO()
    seen = set()
    table = None
    for line in io.BytesIO(data):
        if table is None:
            match = re.fullmatch(rb'COPY public\.([a-z_]+) \([a-z_, "0-9]+\) FROM stdin;\n', line)
            if not match:
                if line.startswith((b'COPY ', b'INSERT ')):
                    raise ValueError('unsupported dump')
                continue
            table = match[1].decode()
            if table in seen or table not in KEEP | HISTORY:
                raise ValueError('unexpected table')
            seen.add(table)
        if table in KEEP:
            out.write(line)
        if line == b'\\.\n':
            table = None
    if table is not None or seen != KEEP | HISTORY:
        raise ValueError('incomplete COPY set')
    return out.getvalue()

def rebuild_database(blob):
    dst = io.BytesIO()
    with tarfile.open(fileobj=io.BytesIO(blob),mode='r:gz') as src, tarfile.open(fileobj=dst,mode='w:gz') as out:
        for item in src:
            if not item.isfile():
                raise ValueError('unsupported entry')
            data = src.extractfile(item).read()
            if item.name == 'data.sql':
                data = project(data)
            elif item.name == 'rows':
                lines = data.splitlines(keepends=True)
                if len(lines)!=6:
                    raise ValueError('missing row checksums')
                data = b''.join(lines[-2:])
            elif item.name == 'counts':
                if data.strip().split(b'|')[-1]!=b'2':
                    raise ValueError('device count')
                data=b'0|0|0|2\n'
            item.size=len(data)
            out.addfile(item,io.BytesIO(data))
    return dst.getvalue()
