import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
import {nodeControl} from './fixtures/node-control.js';

const fixture = await nodeControl(import.meta.url);

test('gateway logs who closed a connection and when a media transport is replaced', {timeout: 20_000}, async t => {
  const rows: Record<string, unknown>[] = [];
  t.mock.method(console, 'info', (line: unknown) => { if (typeof line === 'string' && line.startsWith('{')) rows.push(JSON.parse(line)); });
  const app = await start({port: 0, rtcPort: 50168, workerCount: 1});
  const base = `127.0.0.1:${(app.server.address() as AddressInfo).port}`, sockets: WebSocket[] = [];
  const open = async (perMessageDeflate = true) => {
    const ws = new WebSocket(`ws://${base}/signal`, {perMessageDeflate});
    sockets.push(ws);
    await once(ws, 'open');
    let id = 0;
    const request = (method: string, data: unknown) => new Promise<any>(resolve => {
      const requestId = ++id;
      ws.on('message', raw => { const message = JSON.parse(decodeRawData(raw)); if (message.id === requestId) resolve(message); });
      ws.send(JSON.stringify({id: requestId, method, data}));
    });
    return {ws, request};
  };
  const join = async (subject: string, perMessageDeflate = true) => {
    const response = await fetch(`http://${base}/v1/grants`, {
      method: 'POST', headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({room: `close-log-${randomUUID()}`, subject}),
    });
    const grant = await response.json();
    const {ws, request} = await open(perMessageDeflate);
    const joined = await request('join', {...grant, protocol: 1, signalingContinuity: 1});
    assert.ok(joined.result, JSON.stringify(joined.error));
    return {ws, request, connection: joined.result.connection as string, resumeKey: joined.result.signalingResumeKey as string};
  };
  const logged = async (event: string, connection: string) => {
    for (let i = 0; i < 100; i++) {
      const row = rows.find(entry => entry.event === event && entry.connection === connection);
      if (row) return row;
      await delay(20);
    }
    assert.fail(`${event} was not logged`);
  };
  try {
    const leaver = await join('leaver');
    const first = await leaver.request('createTransport', {direction: 'recv'});
    await leaver.request('closeTransport', {transportId: first.result.id});
    assert.ok((await leaver.request('createTransport', {direction: 'recv'})).result);
    assert.equal((await logged('media_transport_replaced', leaver.connection)).transport, 'recv');
    leaver.ws.close(4008, 'leave');
    assert.deepEqual(await logged('connection_leave', leaver.connection), {
      event: 'connection_leave', connection: leaver.connection, reason: 'signal_closed', code: 4008, closed_by: 'client', cause: 'leave',
    });

    const [navigated, suspended] = [await join('navigated'), await join('suspended')];
    const [dropped, stayed] = [await join('dropped'), await join('stayed')];
    for (const {ws} of [navigated, dropped, stayed]) ws.send(JSON.stringify({method: 'leaving'}));
    dropped.ws.close(1000);
    for (const {ws} of [navigated, suspended, stayed]) ws.close(1001);
    for (const {connection} of [navigated, suspended, dropped, stayed]) await logged('signaling_recovery_start', connection);
    const left = () => rows.flatMap(row => row.event === 'connection_leave' && row.reason === 'signal_timeout' ? [row.connection] : []);
    const back = await open();
    assert.ok((await back.request('resumeSignal', {key: stayed.resumeKey, cursor: 0})).result);
    back.ws.close(1001);
    await delay(3_500);
    assert.deepEqual(left(), []);
    await delay(2_500);
    assert.deepEqual(left(), [navigated.connection]);

    const flooder = await join('flooder', false);
    const transport = await flooder.request('createTransport', {direction: 'recv'});
    for (let i = 0; i < 80; i++) flooder.ws.send(JSON.stringify({id: 1000 + i, method: 'restartIce', data: {transportId: transport.result.id}}));
    const kicked = await logged('connection_leave', flooder.connection);
    assert.equal(kicked.closed_by, 'gateway');
    assert.equal(kicked.cause, 'slow_consumer_queue');

    const burst = await join('compressed-burst');
    const answered = Array.from({length: 80}, () => burst.request('setReceiverDemand', {}));
    const outcome = await Promise.race([Promise.all(answered).then(() => 'answered'), once(burst.ws, 'close').then(([code]) => code)]);
    assert.ok(outcome === 'answered' || outcome === 4008, `a compressed burst is answered or refused, not lost: ${outcome}`);
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close();
  }
});
