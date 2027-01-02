import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {Call} from '../packages/core/src/engine.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('a relay-only join fails before setting up media during a relay outage', async () => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const requests: string[] = [];
  server.on('connection', ws => ws.on('message', raw => {
    const {id, method} = JSON.parse(decodeRawData(raw));
    requests.push(method);
    ws.send(JSON.stringify({id, result:{relayUnavailable:true, iceServers:[], actions:['subscribe'], session:'session', incarnation:1}}));
  }));
  const call = new Call({iceTransportPolicy:'relay'});
  try {
    await call.connect(`ws://127.0.0.1:${address.port}`);
    await assert.rejects(call.join({token:'fixture', project:'alpha', room:'room', session:'session', incarnation:1}), {code:'turn_unavailable'});
    assert.deepEqual(requests, ['join']);
  } finally {
    await call.leave();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('a relay-only join without media actions needs no relay during an outage', async () => {
  const server = new WebSocketServer({host:'127.0.0.1', port:0});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.on('connection', ws => ws.on('message', raw => {
    const {id} = JSON.parse(decodeRawData(raw));
    ws.send(JSON.stringify({id, result:{relayUnavailable:true, iceServers:[], actions:[], connection:'local', session:'session', incarnation:1}}));
  }));
  const call = new Call({iceTransportPolicy:'relay'});
  try {
    await call.connect(`ws://127.0.0.1:${address.port}`);
    await call.join({token:'fixture', project:'alpha', room:'room', session:'session', incarnation:1});
  } finally {
    await call.leave();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
