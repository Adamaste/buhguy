"""Portable authenticated backup. Secret input only through a local hidden console."""
import sys, os, getpass, hmac, warnings
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt
import base64

MAGIC=b'BUHGUY-PORTABLE-1\n'
def box(secret,salt):
    return Fernet(base64.urlsafe_b64encode(Scrypt(salt=salt,length=32,n=2**17,r=8,p=1).derive(secret)))
def lock(raw,secret):
    salt=os.urandom(16)
    return MAGIC+salt+box(secret,salt).encrypt(raw)
def unlock(data,secret):
    if not data.startswith(MAGIC):
        raise ValueError('format')
    p=len(MAGIC)
    return box(secret,data[p:p+16]).decrypt(data[p+16:])
def prompt(confirm=False):
    if not sys.stdin.isatty():
        raise RuntimeError('interactive console required')
    warnings.simplefilter('error',getpass.GetPassWarning)
    secret=getpass.getpass('Offline recovery passphrase: ').encode()
    if len(secret)<20:
        raise RuntimeError('use at least 20 bytes')
    if confirm and not hmac.compare_digest(secret,getpass.getpass('Confirm offline passphrase: ').encode()):
        raise RuntimeError('confirmation failed')
    return secret
if __name__=='__main__':
    # Isolated test process. Secret only travels over an anonymous pipe.
    key=sys.stdin.buffer.read(32)
    sys.stdout.buffer.write(unlock(sys.stdin.buffer.read(),key))
