import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test} from 'node:test';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {nodeControl} from './fixtures/node-control.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const fixture = await nodeControl(import.meta.url);

function connectWs(url: string) {
  const ws = new WebSocket(url);
  const waiters = new Map<number, (message: any) => void>();
  let seq = 0;
  ws.on('message', raw => {
    const message = JSON.parse(decodeRawData(raw));
    const waiter = message.id === undefined ? undefined : waiters.get(message.id);
    if (waiter) {
      waiters.delete(message.id);
      waiter(message);
    }
  });
  ws.on('error', () => {});
  const ready = once(ws, 'open');
  const request = (method: string, data: unknown = {}) => new Promise<any>((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timed out`)); }, 8000);
    waiters.set(id, message => { clearTimeout(timer); resolve(message); });
    ws.send(JSON.stringify({id, method, data}));
  });
  return {ws, ready, request};
}

test('metering spool death fails admission closed and recovers after in-process respawn', {timeout: 30_000}, async () => {
  const previousRestartMs = process.env.FLOCK_SPOOL_RESTART_MS;
  process.env.FLOCK_SPOOL_RESTART_MS = '1500';
  const app = await start({port: 0, rtcPort: 50929, workerCount: 1, testFaults: true});
  const base = 'http://127.0.0.1:' + (app.server.address() as {port: number}).port;
  const signal = base.replace('http:', 'ws:') + '/signal';
  const room = 'spool-gateway-' + randomUUID();
  const sockets: WebSocket[] = [];
  const mint = async (subject: string) => (await fetch(base + '/v1/grants', {
    method: 'POST',
    headers: {authorization: `Bearer ${fixture.alpha.secret}`},
    body: JSON.stringify({room, subject}),
  })).json();
  const waitFor = async (check: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(label);
  };
  try {
    const alice = connectWs(signal);
    sockets.push(alice.ws);
    await alice.ready;
    const aliceJoin = await alice.request('join', {...await mint('alice'), protocol: 1});
    assert.ok(aliceJoin.result?.connection);

    await (app as any).testKillSpoolWorker();

    const produce = await alice.request('produce', {
      transportId: 'missing',
      kind: 'audio',
      source: 'mic',
      rtpParameters: {codecs: [{mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2}], encodings: [{ssrc: 55555}]},
    });
    assert.equal(produce.error?.code, 'metering_unavailable');

    const bob = connectWs(signal);
    sockets.push(bob.ws);
    await bob.ready;
    const bobJoin = await bob.request('join', {...await mint('bob'), protocol: 1});
    assert.equal(bobJoin.error?.code, 'metering_unavailable');

    const notReady = await fetch(base + '/health/ready');
    assert.equal(notReady.status, 503);

    const degradedMetrics = await (await fetch(base + '/metrics')).text();
    assert.match(degradedMetrics, /^flock_degraded 1$/m);
    assert.match(degradedMetrics, /^flock_metering_spool_alive 0$/m);

    await waitFor(async () => {
      const metrics = await (await fetch(base + '/metrics')).text();
      return /^flock_metering_spool_alive 1$/m.test(metrics);
    }, 'metering spool did not respawn');

    const carol = connectWs(signal);
    sockets.push(carol.ws);
    await carol.ready;
    const carolJoin = await carol.request('join', {...await mint('carol'), protocol: 1});
    assert.ok(carolJoin.result?.connection);

    const recoveredProduce = await carol.request('produce', {
      transportId: 'missing',
      kind: 'audio',
      source: 'mic',
      rtpParameters: {codecs: [{mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2}], encodings: [{ssrc: 55556}]},
    });
    assert.notEqual(recoveredProduce.error?.code, 'metering_unavailable');

    const healthyMetrics = await (await fetch(base + '/metrics')).text();
    assert.match(healthyMetrics, /^flock_degraded 0$/m);
    assert.match(healthyMetrics, /^flock_metering_spool_alive 1$/m);
    assert.match(healthyMetrics, /^flock_metering_spool_restarts_total [1-9]\d*$/m);
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close();
    if (previousRestartMs === undefined) delete process.env.FLOCK_SPOOL_RESTART_MS;
    else process.env.FLOCK_SPOOL_RESTART_MS = previousRestartMs;
  }
});
