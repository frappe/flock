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
const rtp = (codec: Record<string, unknown>, ssrc: number, cname: string) => ({ codecs: [codec], encodings: [{ ssrc }], rtcp: { cname } });
const tick = () => new Promise(r => setTimeout(r, 30));

test('gateway serves ETag 304, produce({paused}), soft-mute pause/resume, and batched resume', async () => {
  const app = await start({ port: 0, rtcPort: 50164, workerCount: 1 });
  const port = (app.server.address() as AddressInfo).port, baseUrl = `http://127.0.0.1:${port}`, room = `soft-mute-${randomUUID()}`, sockets: WebSocket[] = [];
  async function connectPeer(subject: string) {
    const grant = await (await fetch(`${baseUrl}/v1/grants`, { method: 'POST', headers: { authorization: `Bearer ${fixture.alpha.secret}` }, body: JSON.stringify({ room, subject, actions: ['publish_audio', 'publish_video', 'publish_screen', 'subscribe'] }) })).json() as Record<string, unknown>;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
    sockets.push(ws); await new Promise<void>(r => ws.once('open', r));
    let seq = 0;
    const events: RpcReply[] = [], waiters = new Map<number, (msg: RpcReply) => void>();
    ws.on('message', raw => {
      const msg = JSON.parse(decodeRawData(raw)) as RpcReply;
      if (typeof msg.id === 'number') { const cb = waiters.get(msg.id); if (cb) { waiters.delete(msg.id); cb(msg); } }
      else if (msg.event) events.push(msg);
    });
    const req = (method: string, data: Record<string, unknown> = {}) => new Promise<RpcReply>((resolve, reject) => {
      const id = ++seq, timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timed out`)); }, 5000);
      waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
      ws.send(JSON.stringify({ id, method, data }));
    });
    const joined = await req('join', { ...grant, protocol: 1 });
    assert.ok(joined.result, `join failed: ${JSON.stringify(joined.error)}`);
    return { req, events, joined: joined.result };
  }
  try {
    const capsRes = await fetch(`${baseUrl}/v1/rtp-capabilities`), etag = capsRes.headers.get('etag');
    assert.equal(capsRes.status, 200); assert.ok(etag && etag.startsWith('"'));
    for (const [inm, status] of [[etag, 304], [`W/${etag}`, 304], [`"other", W/${etag}`, 304], ['*', 304], ['"mismatch"', 200]] as const)
      assert.equal((await fetch(`${baseUrl}/v1/rtp-capabilities`, { headers: { 'if-none-match': inm } })).status, status);
    const alice = await connectPeer('alice'), bob = await connectPeer('bob');
    const sendT = (await alice.req('createTransport', { direction: 'send' })).result as { id: string };
    const recvT = (await bob.req('createTransport', { direction: 'recv' })).result as { id: string };
    const bobCaps = bob.joined.rtpCapabilities as Record<string, unknown>;
    const audioProd = (await alice.req('produce', { transportId: sendT.id, kind: 'audio', paused: true, rtpParameters: rtp({ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }, 11101, 'a-11101') })).result as { id: string };
    const videoProd = (await alice.req('produce', { transportId: sendT.id, kind: 'video', rtpParameters: rtp({ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }, 22201, 'v-22201') })).result as { id: string };
    await tick();
    assert.equal(bob.events.find(e => e.event === 'producer' && e.data?.id === audioProd.id)?.data?.paused, true);
    assert.equal(bob.events.find(e => e.event === 'producer' && e.data?.id === videoProd.id)?.data?.paused, false);
    for (const [peer, payload, code] of [[alice, {}, 'invalid_request'], [alice, { producerId: 'nonexistent' }, 'scope_mismatch'], [bob, { producerId: audioProd.id }, 'scope_mismatch']] as const)
      assert.equal((await peer.req('pauseProducer', payload)).error?.code, code);
    const cAudio = (await bob.req('consume', { transportId: recvT.id, producerId: audioProd.id, rtpCapabilities: bobCaps })).result as { id: string };
    const cVideo = (await bob.req('consume', { transportId: recvT.id, producerId: videoProd.id, rtpCapabilities: bobCaps })).result as { id: string };
    for (const [peer, payload, code] of [[bob, { consumerIds: [] }, 'invalid_request'], [bob, { consumerIds: Array.from({ length: 65 }, (_, i) => `c-${i}`) }, 'invalid_request'], [bob, { consumerIds: [123] }, 'invalid_request'], [bob, { consumerId: '' }, 'invalid_request'], [alice, { consumerIds: [cAudio.id] }, 'scope_mismatch']] as const)
      assert.equal((await peer.req('resume', payload)).error?.code, code);
    assert.deepEqual((await bob.req('resume', { consumerIds: [cAudio.id, cVideo.id, cAudio.id] })).result, {});
    bob.events.length = 0;
    assert.deepEqual((await alice.req('resumeProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: false });
    assert.deepEqual((await alice.req('pauseProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: true });
    await tick();
    assert.ok(bob.events.some(e => e.event === 'producerResumed' && e.data?.id === audioProd.id && e.data?.paused === false));
    assert.ok(bob.events.some(e => e.event === 'producerPaused' && e.data?.id === audioProd.id && e.data?.paused === true));
    assert.equal(bob.events.some(e => e.event === 'receiverEvicted'), false);
    bob.events.length = 0; assert.deepEqual((await alice.req('pauseProducer', { producerId: audioProd.id })).result, { id: audioProd.id, paused: true });
    await tick();
    assert.equal(bob.events.some(e => e.event === 'producerPaused'), false);
  } finally { for (const ws of sockets) ws.terminate(); await app.close(); }
});
