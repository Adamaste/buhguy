"""Offline tests, no access to configured vault, SSH or the Docker daemon."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, call

kit = Path(__file__).resolve().parents[1] / 'deploy/clean'
os.environ['BUHGUY_CONFIG'] = str(kit / 'config.json')
sys.path.insert(0,str(kit))
import ops

def header(server=b'18.7', client=b'18.7', db=b'finance_receipt_collector'):
    def field(value):
        return b'\0'+len(value).to_bytes(4,'little')+value
    return (b'PGDMP\x01\x10\x00\x04\x08\x01\x01'+bytes(35)+field(db)
            +field(server)+field(client)+b'only a header')

class Recovery(unittest.TestCase):
    def test_metadata(self):
        for minor in (6,7):
            ver=f'18.{minor} (Debian)'.encode()
            self.assertEqual(ops.dump_version(header(ver,ver)),180000+minor)
        for dump in (b'',header()[:90],header(b'19.0'),header(b'18.6'),
                     header(b'18.8',b'18.8'),header(db=b'other'),
                     header().replace(b'PGDMP',b'wrong'),header(b'18.7-injected')):
            with self.assertRaises(RuntimeError): ops.dump_version(dump)

    def test_images(self):
        with patch.object(ops,'run') as run:
            for ver in (180005,180008,190000,180006.0,'postgres:18.6'):
                with self.assertRaises(RuntimeError): ops.restore_image(ver)
            run.assert_not_called()
            for ver in (180006,180007):
                ref='postgres@sha256:'+ops.PG_INDEX[ver]
                for bad in ([],['evil/'+ref],['postgres@sha256:'+'0'*64]):
                    run.return_value=json.dumps(bad)
                    with self.assertRaises(RuntimeError): ops.restore_image(ver)
                run.return_value=json.dumps([ref])
                self.assertEqual(ops.restore_image(ver),'docker.io/library/'+ref)
            run.side_effect=RuntimeError('absent')
            with self.assertRaises(RuntimeError): ops.restore_image(180007)
            self.assertTrue(all(c.args[0][:3]==['docker','image','inspect'] for c in run.call_args_list))

    def test_ack_only_after_verified_restore(self):
        name='finance-20261218T000000Z.dump'
        data=header()
        h=ops.digest(data)
        def archive(checksum):
            return ops.archive({name:data,name+'.sha256':(checksum+'  '+name+'\n').encode()})
        key=ops.Fernet(ops.Fernet.generate_key())
        with tempfile.TemporaryDirectory() as tmp, patch.object(ops,'vault',Path(tmp)), \
                patch.object(ops,'remote') as remote, patch.object(ops,'cipher',return_value=key), \
                patch.object(ops,'run') as run:
            minimal=Path(tmp)/'clean-other.bg'
            minimal.write_bytes(b'untouched')
            remote.return_value=archive('0'*64)
            with self.assertRaises(RuntimeError): ops.collect()
            run.assert_not_called()
            remote.return_value=archive(h)
            inspect=json.dumps(['postgres@sha256:'+ops.PG_INDEX[180007]])
            for answers in ([RuntimeError('missing')],[inspect,RuntimeError('bad restore')],[inspect,b'NOT_FULL_OK']):
                run.side_effect=answers
                with self.assertRaises(RuntimeError): ops.collect()
                self.assertEqual(remote.call_args,call('collect'))
                self.assertEqual(key.decrypt(next(Path(tmp).glob('*.encrypted')).read_bytes()),data)
            self.assertTrue(all(c==call('collect') for c in remote.call_args_list))
            remote.reset_mock()
            remote.side_effect=[archive(h),b'VERIFY_OK',b'EMPTY\n']
            run.side_effect=[inspect,b'FULL_OK\n']
            with patch('builtins.print'):
                ops.collect()
            self.assertEqual(remote.call_args_list,[call('collect'),call('acknowledge',name=name,checksum=h),call('collect')])
            self.assertIn('--pull=never',run.call_args.args[0])
            self.assertEqual(minimal.read_bytes(),b'untouched')

    def test_empty_only_at_bootstrap(self):
        def database(counts):
            fields = dict.fromkeys(['pre.sql','post.sql','data.sql','roles.sql','grants.sql','rows'],b'x')
            fields.update(counts=counts,version=b'180007')
            return ops.archive(fields)
        empty=database(b'0|0|0|2')
        with self.assertRaises(RuntimeError): ops.package(empty,b'state','test')
        with self.assertRaises(RuntimeError): ops.package(database(b'0|0|0|1'),b'state','test',bootstrap=True)
        with self.assertRaises(RuntimeError): ops.package(database(b'1|0|0|2'),b'state','test',bootstrap=True)
        self.assertEqual(ops.validate(ops.package(empty,b'state','test',bootstrap=True))['postgres'],180007)

if __name__=='__main__':
    unittest.main()
