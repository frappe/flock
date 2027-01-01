#!/usr/bin/env python3
"""Wire-level TURN auth and peer denial checks; no credentials printed."""
import base64
import hashlib
import hmac
import os
import socket
import ssl
import struct
import time
from pathlib import Path
HOST=os.getenv('PROBE_TURN_HOST','127.0.0.1'); PORT=int(os.getenv('TURN_PORT','3478'))
COOKIE=0x2112a442

def attr(t,b): return struct.pack('!HH',t,len(b))+b+b'\0'*((-len(b))%4)
def message(t, attrs, key=None):
    tx=os.urandom(12); body=b''.join(attrs)
    header=struct.pack('!HHI12s',t,len(body)+(24 if key else 0),COOKIE,tx)
    if key: body+=attr(8,hmac.new(key,header+body,hashlib.sha1).digest())
    return header+body

def parse(data):
    assert len(data)>=20
    t,n=struct.unpack('!HH',data[:4]); out={}; i=20
    while i<20+n:
        kind, length = struct.unpack('!HH', data[i:i+4]); out[kind] = data[i+4:i+4+length]; i += 4 + ((length + 3) // 4) * 4
    return t,out

def code(attrs): return (attrs[9][2]&7)*100+attrs[9][3] if 9 in attrs else None

def session(protocol):
    if protocol=='udp':
        s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(4);s.connect((HOST,PORT))
    else:
        s=socket.create_connection((HOST,int(os.getenv('TURN_TLS_PORT','5349')) if protocol=='tls' else PORT),4)
        if protocol=='tls': s=ssl._create_unverified_context().wrap_socket(s,server_hostname=HOST)
    def request(t,attrs,key=None):
        s.sendall(message(t,attrs,key))
        if protocol=='udp': return parse(s.recv(65535))
        def read(n):
            b=b''
            while len(b)<n:
                p=s.recv(n-len(b))
                if not p: raise RuntimeError('TURN closed')
                b+=p
            return b
        head=read(20); return parse(head+read(struct.unpack('!H',head[2:4])[0]))
    return s,request
secret = Path(os.getenv('TURN_SECRET_FILE', '.dev/data/turn-secret')).read_text(encoding='utf-8').strip().encode()
def probe():
    for proto in ['udp','tcp','tls']:
        for scenario in ['anonymous','expired','forged','valid']:
            s,req=session(proto)
            try:
                _,challenge=req(3,[attr(25,b'\x11\0\0\0')]); assert code(challenge)==401,(proto,scenario,challenge)
                if scenario=='anonymous': print(proto,scenario,'401');continue
                username=f'{int(time.time())+(-60 if scenario=="expired" else 120)}:alpha:probe'.encode()
                password=base64.b64encode(hmac.new(secret,username,hashlib.sha1).digest()) if scenario!='forged' else b'forged'
                realm=challenge[20]; nonce=challenge[21]
                key=hashlib.md5(username+b':'+realm+b':'+password).digest()
                auth=[attr(6,username),attr(20,realm),attr(21,nonce)]
                t,a=req(3,[attr(25,b'\x11\0\0\0'), *auth],key)
                if scenario!='valid': assert code(a) in [401,441],(t,a); print(proto,scenario,code(a));continue
                assert t==0x103,(t,a); print(proto,'valid allocation accepted')
                for ip in ['127.0.0.2','10.0.0.1','172.16.0.1','169.254.169.254','192.168.1.1','8.8.8.8']:
                    encoded=struct.pack('!BBH',0,1,50000^(COOKIE>>16))+bytes(x^y for x,y in zip(socket.inet_aton(ip),struct.pack('!I',COOKIE),strict=True))
                    t,a=req(8,[attr(18,encoded), *auth],key)
                    allowed=os.getenv('PROBE_SFU_PRIVATE_EXCEPTION')
                    if ip==allowed:
                        assert t==0x108,(ip,t,a);print(proto,'SFU mapping exception allowed',ip)
                    else:
                        assert code(a)==403,(ip,t,a);print(proto,'peer denied',ip,403)
            finally: s.close()


if __name__ == '__main__':
    probe()
