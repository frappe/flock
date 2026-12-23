import {test} from 'node:test';
import assert from 'node:assert/strict';
import {controlUrl} from '@flock/processing-protocol';

test('workers send their key to Control in plain HTTP only on this host or a private network',()=>{
 for(const url of ['http://127.0.0.1:8020','http://[::1]:8020','http://[fdaa:1::7]:8020','http://10.0.0.4:8020','http://172.16.0.4:8020','https://control.example.com'])
  assert.equal(controlUrl(url).origin,url);
 for(const url of ['http://control.example.com','http://203.0.113.10:8020','http://172.32.0.1:8020','http://10.0.0.4.example.com','http://[2001:db8::1]:8020','ws://127.0.0.1:8020','https://user:key@control.example.com'])
  assert.throws(()=>controlUrl(url),/TLS outside a private network/);
});
