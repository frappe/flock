import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {WebSocket} from 'ws';
import {nodeControl} from './fixtures/node-control.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const fixture = await nodeControl(import.meta.url);
const require = createRequire(import.meta.url);
require('mediasoup').version = '3.33.0';
require('../scripts/mediasoup-release.json').version = '3.33.0';
const {start} = await import('../packages/server/src/index.js');

test('gateway keeps separate audio and video receive transports after a mediasoup upgrade', async () => {
  const app = await start({port: 7861, rtcPort: 50164});
  let ws: WebSocket | undefined;
  try {
    const response = await fetch('http://127.0.0.1:7861/v1/grants', {
      method: 'POST',
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({room: `split-${crypto.randomUUID()}`, subject: 'viewer'}),
    });
    const grant = await response.json();
    const socket = ws = new WebSocket('ws://127.0.0.1:7861/signal');
    await new Promise(resolve => socket.once('open', resolve));
    let id = 0;
    const request = (method: string, data: unknown) => new Promise<any>(resolve => {
      const requestId = ++id;
      socket.on('message', raw => {
        const message = JSON.parse(decodeRawData(raw));
        if (message.id === requestId) resolve(message);
      });
      socket.send(JSON.stringify({id: requestId, method, data}));
    });
    const joined = await request('join', grant);
    assert.equal(joined.result?.separateReceiveKinds, true, JSON.stringify(joined.error));
    for (const receiveKind of ['video', 'audio']) {
      const created = await request('createTransport', {direction: 'recv', receiveKind});
      assert.ok(created.result?.id, JSON.stringify(created.error));
    }
  } finally {
    ws?.terminate();
    await app.close();
  }
});
