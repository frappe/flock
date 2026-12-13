import { nodeControl } from './fixtures/node-control.js';
const fixture = await nodeControl(import.meta.url);
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { start } from '../packages/server/src/index.js';
import { decodeRawData } from '../packages/server/src/ws-data.js';

type RpcReply = { id?: number; result?: Record<string, unknown>; error?: { code: string; message: string }; event?: string; data?: Record<string, unknown> };

const opusParams = (ssrc: number) => ({ codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }], encodings: [{ ssrc }], rtcp: { cname: `a-${ssrc}` } });
const vp8Params = (ssrc: number) => ({ codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }], encodings: [{ ssrc }], rtcp: { cname: `v-${ssrc}` } });

test('gateway serves ETag 304, produce({paused}), soft-mute pause/resume, and batched resume', async () => {
  const app = await start({ port: 0, rtcPort: 50164, workerCount: 1 });
  const port = (app.server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const room = `track3-${randomUUID()}`;
  const sockets: WebSocket[] = [];

  async function connectPeer(subject: string) {
    const grant = await (await fetch(`${baseUrl}/v1/grants`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fixture.alpha.secret}` },
      body: JSON.stringify({ room, subject, actions: ['publish_audio', 'publish_video', 'publish_screen', 'subscribe'] }),
    })).json() as Record<string, unknown>;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
    sockets.push(ws);
    await new Promise<void>(r => ws.once('open', r));
    let seq = 0;
    const events: RpcReply[] = [];
    const waiters = new Map<number, (msg: RpcReply) => void>();
    ws.on('message', raw => {
      const msg = JSON.parse(decodeRawData(raw)) as RpcReply;
      if (typeof msg.id === 'number') {
        const cb = waiters.get(msg.id);
        if (cb) { waiters.delete(msg.id); cb(msg); }
      } else if (msg.event) events.push(msg);
    });
    const request = (method: string, data: Record<string, unknown> = {}) =>
      new Promise<RpcReply>((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timed out`)); }, 5000);
        waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
        ws.send(JSON.stringify({ id, method, data }));
      });
    const joined = await request('join', { ...grant, protocol: 1 });
    assert.ok(joined.result, `join failed: ${JSON.stringify(joined.error)}`);
    return { request, events, joined: joined.result };
  }

  try {
    const capsRes = await fetch(`${baseUrl}/v1/rtp-capabilities`);
    assert.equal(capsRes.status, 200);
    const etag = capsRes.headers.get('etag');
    assert.ok(etag && etag.startsWith('"'));
    for (const inm of [etag, `W/${etag}`, `"other", W/${etag}`, '*']) {
      assert.equal((await fetch(`${baseUrl}/v1/rtp-capabilities`, { headers: { 'if-none-match': inm } })).status, 304);
    }
    assert.equal((await fetch(`${baseUrl}/v1/rtp-capabilities`, { headers: { 'if-none-match': '"mismatch"' } })).status, 200);

    const alice = await connectPeer('alice');
    const bob = await connectPeer('bob');
    const sendT = (await alice.request('createTransport', { direction: 'send' })).result as { id: string };
    const recvT = (await bob.request('createTransport', { direction: 'recv' })).result as { id: string };
    const bobCaps = bob.joined.rtpCapabilities as Record<string, unknown>;

    const audioProd = (await alice.request('produce', { transportId: sendT.id, kind: 'audio', paused: true, rtpParameters: opusParams(11101) })).result as { id: string };
    const videoProd = (await alice.request('produce', { transportId: sendT.id, kind: 'video', rtpParameters: vp8Params(22201) })).result as { id: string };
    await new Promise(r => setTimeout(r, 30));
    assert.equal(bob.events.find(e => e.event === 'producer' && e.data?.id === audioProd.id)?.data?.paused, true);
    assert.equal(bob.events.find(e => e.event === 'producer' && e.data?.id === videoProd.id)?.data?.paused, false);

    assert.equal((await alice.request('pauseProducer', {})).error?.code, 'invalid_request');
    assert.equal((await alice.request('pauseProducer', { producerId: 'nonexistent' })).error?.code, 'scope_mismatch');
    assert.equal((await bob.request('pauseProducer', { producerId: audioProd.id })).error?.code, 'scope_mismatch');

    const cAudio = (await bob.request('consume', { transportId: recvT.id, producerId: audioProd.id, rtpCapabilities: bobCaps })).result as { id: string };
    const cVideo = (await bob.request('consume', { transportId: recvT.id, producerId: videoProd.id, rtpCapabilities: bobCaps })).result as { id: string };

    assert.equal((await bob.request('resume', { consumerIds: [] })).error?.code, 'invalid_request');
    assert.equal((await bob.request('resume', { consumerIds: Array.from({ length: 65 }, (_, i) => `c-${i}`) })).error?.code, 'invalid_request');
    assert.equal((await bob.request('resume', { consumerIds: [123] })).error?.code, 'invalid_request');
    assert.equal((await bob.request('resume', { consumerId: '' })).error?.code, 'invalid_request');
    assert.equal((await alice.request('resume', { consumerIds: [cAudio.id] })).error?.code, 'scope_mismatch');
    assert.deepEqual((await bob.request('resume', { consumerIds: [cAudio.id, cVideo.id, cAudio.id] })).result, {});

    bob.events.length = 0;
    assert.deepEqual((await alice.request('resumeProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: false });
    assert.deepEqual((await alice.request('pauseProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: true });
    await new Promise(r => setTimeout(r, 30));
    assert.ok(bob.events.some(e => e.event === 'producerResumed' && e.data?.id === audioProd.id && e.data?.paused === false));
    assert.ok(bob.events.some(e => e.event === 'producerPaused' && e.data?.id === audioProd.id && e.data?.paused === true));
    assert.equal(bob.events.some(e => e.event === 'receiverEvicted'), false);
    bob.events.length = 0;
    assert.deepEqual((await alice.request('pauseProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: true });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(bob.events.some(e => e.event === 'producerPaused'), false);
  } finally {
    for (const ws of sockets) ws.terminate();
    await app.close();
  }
});
