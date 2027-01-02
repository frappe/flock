import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test} from 'node:test';
import {WebSocketServer} from 'ws';
import {Call} from '../packages/core/src/engine.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

test('rebuild preserves acknowledged camera selection, including empty demand, until leave', {timeout: 10000}, async () => {
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'ws://127.0.0.1:' + address.port;
  const grant = {token: 'test', project: 'p', room: 'r', session: 's', incarnation: 1};
  const joins: unknown[] = [];
  server.on('connection', socket => socket.on('message', raw => {
    const {id, method, data} = JSON.parse(decodeRawData(raw));
    if (method === 'join') joins.push(data.initialReceiverDemand);
    const result = method === 'join'
      ? {actions: [], connection: 'viewer', session: 's', incarnation: 1, receiverDemandRevision: data.initialReceiverDemand?.revision ?? 0}
      : {revision: data?.revision};
    socket.send(JSON.stringify({id, result}));
  }));
  const call = new Call({recovery: {freshGrant: async () => grant}});
  const camera = {producerId: 'cam', spatialLayer: 0, temporalLayer: 2};
  try {
    await call.connect(url);
    await call.join(grant);
    for (const demand of [
      {revision: 1, visible: [camera], pins: [{...camera, producerId: 'pin'}]},
      {revision: 2, visible: [], pins: []},
    ]) {
      await call.setReceiverDemand(demand.revision, demand);
      const recovered = new Promise<void>(resolve => {
        call.onRecoveryChange = state => { if (state === 'media_pending') resolve(); };
      });
      for (const client of server.clients) client.close(1001, 'gateway_shutdown');
      await recovered;
      assert.deepEqual(joins.at(-1), demand);
    }
    await call.leave();
    await call.connect(url);
    await call.join({...grant, room: 'other'});
    assert.equal(joins.at(-1), undefined);
  } finally {
    await call.leave();
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
});

test('recovery follows the signaling URL in the fresh grant', {timeout: 10000}, async () => {
  const grant = {token: 'test', project: 'p', room: 'r', session: 's', incarnation: 1};
  const servers: WebSocketServer[] = [];
  const joined = [0, 0];
  const urls: string[] = [];
  for (const index of [0, 1]) {
    const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
    servers.push(server);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    urls.push('ws://127.0.0.1:' + address.port);
    server.on('connection', socket => socket.on('message', raw => {
      const {id, method} = JSON.parse(decodeRawData(raw));
      if (method === 'join') joined[index]++;
      socket.send(JSON.stringify({id, result: {actions: [], connection: 'viewer', session: 's', incarnation: 1}}));
    }));
  }
  const call = new Call({recovery: {freshGrant: async () => ({...grant, signaling_url: urls[1]})}});
  try {
    await call.connect(urls[0]);
    await call.join(grant);
    const recovered = new Promise<void>(resolve => {
      call.onRecoveryChange = state => { if (state === 'media_pending') resolve(); };
    });
    for (const client of servers[0].clients) client.close(1001, 'gateway_shutdown');
    await recovered;
    assert.deepEqual(joined, [1, 1]);
  } finally {
    await call.leave();
    for (const server of servers) {
      for (const socket of server.clients) socket.terminate();
      server.close();
    }
  }
});
