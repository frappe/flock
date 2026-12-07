import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocketServer} from 'ws';
import {Call} from '../packages/core/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

type CallInternals = {transports: {prepare: () => Promise<void>; dispose: () => void}; health: {start: () => void}};

test('a join budget that expires after the call is joined resolves the join instead of tearing the call down', async t => {
  const server = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  server.on('connection', ws => ws.on('message', raw => {
    const {id, method} = JSON.parse(decodeRawData(raw));
    if (method === 'join') ws.send(JSON.stringify({id, result: {actions: ['subscribe'], connection: 'newcomer', session: 'session', incarnation: 1,
      expires_at: Math.floor(Date.now() / 1000) + 300, producers: [{id: 'speaker', kind: 'audio', connection: 'other'}]}}));
    else ws.send(JSON.stringify({id, result: {}}));
  }));
  const call = new Call();
  const internals: CallInternals = call as never;
  const lifecycle = internals.transports;
  t.mock.method(lifecycle, 'prepare', async () => {});
  let disposed = 0;
  t.mock.method(lifecycle, 'dispose', () => { disposed++; });
  let releaseSubscriptions!: () => void;
  t.mock.method(call, 'queuePublication' as never, function (this: Call) {
    Reflect.set(this, 'subscriptions', new Promise<void>(resolve => { releaseSubscriptions = resolve; }));
  } as never);
  const health = internals.health;
  const healthStarts = t.mock.method(health, 'start');
  const states: string[] = [];
  call.onStateChange = state => states.push(state);
  try {
    await call.connect(`ws://127.0.0.1:${address.port}`);
    const began = performance.now();
    await call.join({token: 'fixture', project: 'alpha', room: 'room', session: 'session', incarnation: 1});
    assert.ok(performance.now() - began < 3300, 'the join still settles within its budget');
    assert.equal(call.state, 'joined');
    assert.equal(disposed, 0, 'the joined activation is kept');
    assert.ok(states.includes('joined'));
    await call.leave();
    releaseSubscriptions();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(healthStarts.mock.callCount(), 0, 'a call left during the subscription tail never starts health');
  } finally {
    await call.leave();
    releaseSubscriptions?.();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
