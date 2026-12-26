import { nodeControl } from './fixtures/node-control.js';
const fixture = await nodeControl(import.meta.url);
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import * as mediasoup from 'mediasoup';
import { WebSocket } from 'ws';
import { FALLBACK_VIDEO_CODECS, intersectRoomVideoCodecs, routerVideoCodecs, sameCodecList, supportedVideoCodecs } from '../packages/server/src/codecs.js';
import { routerCodecs } from '../packages/server/src/execution.js';
import { start } from '../packages/server/src/index.js';
import { decodeRawData } from '../packages/server/src/ws-data.js';

type ConsumeGate = { entered?: () => void; wait?: Promise<void> };
type RpcMsg = { id?: number; result?: Record<string, unknown>; error?: { code: string; message: string } | string; event?: string; data?: Record<string, unknown> };
const routerCaps: mediasoup.types.RtpCapabilities = {
  codecs: [
    ...routerCodecs.map((c, i) => ({ ...c, preferredPayloadType: 96 + i })),
    ...(['video/rtx', 'video/red', 'video/ulpfec'] as const).map((mimeType, i) => ({ kind: 'video' as const, mimeType, clockRate: 90000, preferredPayloadType: 120 + i, parameters: i === 0 ? { apt: 97 } : undefined })),
  ],
};
const vp8OnlyCaps = { codecs: [{ kind: 'video', mimeType: 'video/VP8', clockRate: 90000, preferredPayloadType: 96 }] };
const audioOnlyCaps = { codecs: [{ kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 }] };
const tick = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const wsAsk = (ws: WebSocket, seq = 0) => async (method: string, data: Record<string, unknown> = {}) => {
  const reply = once(ws, 'message'); ws.send(JSON.stringify({ id: ++seq, method, data }));
  return JSON.parse(String((await reply)[0])) as RpcMsg;
};
const expectRoomCodecs = async (peer: { events: RpcMsg[] }, expected: string[]) => {
  await tick(); assert.deepEqual(peer.events.filter(e => e.event === 'roomCodecs').at(-1)?.data, { video: expected }); peer.events.length = 0;
};

test('codecs helpers enforce strict ortc matching, audio-only pass-through, order, and VP8 fallback', () => {
  const ordered = routerVideoCodecs(routerCaps);
  assert.deepEqual(ordered, ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1']);
  assert.deepEqual(FALLBACK_VIDEO_CODECS, ['video/VP8']);
  assert.equal(sameCodecList(ordered, ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1']), true);
  assert.equal(sameCodecList(ordered, ['video/VP8', 'video/VP9', 'video/H264', 'video/AV1']), false);
  assert.equal(sameCodecList(ordered, ['video/VP8']), false);
  for (const bad of [null, undefined, 42, 'caps', {}, { codecs: 'bad' }]) assert.deepEqual([...(supportedVideoCodecs(routerCaps, bad) ?? [])], []);
  assert.equal(supportedVideoCodecs(routerCaps, audioOnlyCaps), undefined);
  assert.equal(supportedVideoCodecs(routerCaps, { codecs: [] }), undefined);
  const full = supportedVideoCodecs(routerCaps, {
    codecs: [
      { kind: 'video', mimeType: 'video/vp8', clockRate: 90000 }, { kind: 'video', mimeType: 'video/av1', clockRate: 90000 },
      { kind: 'video', mimeType: 'video/h264', clockRate: 90000, parameters: { 'packetization-mode': 1, 'profile-level-id': '42E01F' } },
      { kind: 'video', mimeType: 'video/vp9', clockRate: 90000, parameters: { 'profile-id': 0 } },
    ],
  });
  assert.deepEqual([...(full ?? [])], ordered);
  const matchOne = (mimeType: string, parameters?: Record<string, unknown>) =>
    [...(supportedVideoCodecs(routerCaps, { codecs: [{ kind: 'video', mimeType, clockRate: 90000, parameters }] }) ?? [])];
  assert.deepEqual(matchOne('video/VP9', { 'profile-id': 2 }), []);
  assert.deepEqual(matchOne('video/VP9'), ['video/VP9']);
  for (const p of [{ 'packetization-mode': 1 }, ...['42e01f', '42e028', '42401f', '4d801f', '58c01f'].map(id => ({ 'packetization-mode': 1, 'profile-level-id': id }))])
    assert.deepEqual(matchOne('video/H264', p), ['video/H264'], JSON.stringify(p));
  for (const p of [...['424f1f', '42001f', '64001f', 'zzzzzz', '42e01', 42001].map(id => ({ 'packetization-mode': 1, 'profile-level-id': id })), { 'packetization-mode': 0, 'profile-level-id': '42e01f' }, { 'profile-level-id': '42e01f' }])
    assert.deepEqual(matchOne('video/H264', p), [], JSON.stringify(p));
  assert.deepEqual(intersectRoomVideoCodecs(ordered, [new Set(['video/VP8', 'video/VP9', 'video/AV1']), undefined, new Set(['video/VP9', 'video/VP8'])]), ['video/VP8', 'video/VP9']);
  assert.deepEqual(intersectRoomVideoCodecs(ordered, [new Set(['video/AV1']), new Set(['video/VP9'])]), ['video/VP8']);
  assert.deepEqual(intersectRoomVideoCodecs(['video/VP9', 'video/AV1'], [new Set(['video/AV1']), new Set(['video/VP9'])]), ['video/VP9']);
});

test('gateway negotiates roomVideoCodecs across join, audio-only, setReceiveCapabilities, renew, consume, leave, and recorder', async () => {
  const consuming: ConsumeGate = {};
  const watchWorker = (worker: mediasoup.types.Worker) => worker.observer.on('newrouter', router => router.observer.on('newtransport', transport => {
    const consume = transport.consume.bind(transport);
    transport.consume = (async options => { const consumer = await consume(options); consuming.entered?.(); await consuming.wait; return consumer; }) as typeof transport.consume;
  }));
  mediasoup.observer.on('newworker', watchWorker);
  const app = await start({ port: 0, rtcPort: 50165, workerCount: 1 });
  const port = (app.server.address() as AddressInfo).port;
  const room = `room-codecs-${randomUUID()}`, fullVideo = ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1'];
  const sockets: WebSocket[] = [];
  let release = () => {};

  const issueGrant = async (subject: string, actions: string[], extra: Record<string, unknown> = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/grants`, { method: 'POST', headers: { authorization: `Bearer ${fixture.alpha.secret}` }, body: JSON.stringify({ room, subject, actions, ...extra }) });
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, unknown>;
  };
  const connectPeer = async (subject: string, actions: string[], joinExtra: Record<string, unknown> = {}, grantExtra: Record<string, unknown> = {}) => {
    const grant = await issueGrant(subject, actions, grantExtra);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/signal`);
    sockets.push(ws); await once(ws, 'open');
    let seq = 0; const events: RpcMsg[] = []; const waiters = new Map<number, (m: RpcMsg) => void>();
    ws.on('message', raw => { const m = JSON.parse(decodeRawData(raw)) as RpcMsg; if (typeof m.id === 'number') { waiters.get(m.id)?.(m); waiters.delete(m.id); } else if (m.event) events.push(m); });
    const req = (method: string, data: Record<string, unknown> = {}) => new Promise<RpcMsg>((resolve, reject) => {
      const id = ++seq, t = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timed out`)); }, 5000);
      waiters.set(id, m => { clearTimeout(t); resolve(m); }); ws.send(JSON.stringify({ id, method, data }));
    });
    const joined = await req('join', { ...grant, protocol: 1, ...joinExtra });
    assert.ok(joined.result, `join failed: ${JSON.stringify(joined.error)}`);
    return { req, events, joined: joined.result };
  };

  try {
    const alice = await connectPeer('alice', ['publish_audio', 'publish_video', 'publish_screen', 'subscribe', 'capture_video'], { codecNegotiation: 1, recvRtpCapabilities: routerCaps }, { role: 'host' });
    assert.deepEqual(alice.joined.roomVideoCodecs, fullVideo);
    const audioPeer = await connectPeer('audio-only', ['subscribe'], { codecNegotiation: 1, recvRtpCapabilities: audioOnlyCaps });
    assert.deepEqual(audioPeer.joined.roomVideoCodecs, fullVideo);
    await tick(); assert.equal(alice.events.some(e => e.event === 'roomCodecs'), false);
    await audioPeer.req('leave');
    const legacy = await connectPeer('bob-legacy', ['subscribe']);
    assert.deepEqual(legacy.joined.roomVideoCodecs, ['video/VP8']);
    await expectRoomCodecs(alice, ['video/VP8']);
    await legacy.req('leave'); await expectRoomCodecs(alice, fullVideo);
    const carol = await connectPeer('carol', ['publish_video', 'subscribe'], { codecNegotiation: 1 });
    assert.deepEqual(carol.joined.roomVideoCodecs, fullVideo);
    await tick(); assert.equal(alice.events.some(e => e.event === 'roomCodecs'), false);
    assert.equal(((await carol.req('setReceiveCapabilities', {})).error as { code?: string })?.code, 'invalid_request');
    assert.deepEqual((await carol.req('setReceiveCapabilities', { rtpCapabilities: audioOnlyCaps })).result, { roomVideoCodecs: fullVideo });
    assert.deepEqual((await carol.req('setReceiveCapabilities', { rtpCapabilities: vp8OnlyCaps })).result, { roomVideoCodecs: ['video/VP8'] });
    await expectRoomCodecs(alice, ['video/VP8']);
    assert.deepEqual((await carol.req('renew', { token: (await issueGrant('carol', ['publish_video'])).token })).result?.roomVideoCodecs, fullVideo);
    await expectRoomCodecs(alice, fullVideo);
    assert.deepEqual((await carol.req('renew', { token: (await issueGrant('carol', ['publish_video', 'subscribe'])).token })).result?.roomVideoCodecs, ['video/VP8']);
    await expectRoomCodecs(alice, ['video/VP8']);
    await carol.req('leave'); await expectRoomCodecs(alice, fullVideo);

    const sendT = (await alice.req('createTransport', { direction: 'send' })).result as { id: string };
    const videoProd = (await alice.req('produce', { transportId: sendT.id, kind: 'video', rtpParameters: { codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }], encodings: [{ ssrc: 33301, rid: 'r0' }, { ssrc: 33302, rid: 'r1' }, { ssrc: 33303, rid: 'r2' }], rtcp: { cname: 'v-33301' } } })).result as { id: string };
    const dave = await connectPeer('dave', ['subscribe'], { codecNegotiation: 1 });
    const daveRecv = (await dave.req('createTransport', { direction: 'recv' })).result as { id: string };
    assert.ok((await dave.req('consume', { transportId: daveRecv.id, producerId: videoProd.id, rtpCapabilities: vp8OnlyCaps })).result?.id);
    await expectRoomCodecs(alice, ['video/VP8']);
    await dave.req('leave'); await expectRoomCodecs(alice, fullVideo);

    const screenParams = (ssrc: number) => ({ codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }], encodings: [{ ssrc }], rtcp: { cname: `s-${ssrc}` } });
    const share = (ssrc: number, replaces?: string) => alice.req('produce', { transportId: sendT.id, kind: 'video', source: 'screen', rtpParameters: screenParams(ssrc), replaces });
    assert.equal(alice.joined.producerReplacement, 1);
    const modern = await connectPeer('modern', ['subscribe'], { codecNegotiation: 1, producerReplacement: 1, recvRtpCapabilities: routerCaps });
    const older = await connectPeer('older', ['subscribe'], { codecNegotiation: 1, recvRtpCapabilities: routerCaps });
    const micProd = (await alice.req('produce', { transportId: sendT.id, kind: 'audio', rtpParameters: { codecs: [{ mimeType: 'audio/opus', payloadType: 100, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 33310 }], rtcp: { cname: 'a-33310' } } })).result as { id: string };
    const first = (await share(33320)).result as { id: string };
    assert.ok((await share(33321)).error, 'a second screen needs to replace the first');
    for (const other of [videoProd.id, micProd.id, 'missing']) assert.equal(((await share(33322, other)).error as { code?: string })?.code, 'scope_mismatch');
    const olderRecv = (await older.req('createTransport', { direction: 'recv' })).result as { id: string };
    const entered = new Promise<void>(resolve => { consuming.entered = resolve; });
    consuming.wait = new Promise<void>(resolve => { release = resolve; });
    const late = older.req('consume', { transportId: olderRecv.id, producerId: first.id, rtpCapabilities: routerCaps });
    await Promise.race([entered, late.then(reply => assert.fail(`consume ended early: ${JSON.stringify(reply)}`))]);
    await tick(); modern.events.length = older.events.length = 0;
    const second = (await share(33323, first.id)).result as { id: string };
    assert.ok(second.id, 'the successor is allowed beside a camera, a microphone and the share it replaces');
    assert.equal(((await share(33324, first.id)).error as { code?: string })?.code, 'scope_mismatch', 'a share is replaced once');
    release(); consuming.entered = consuming.wait = undefined;
    assert.equal(((await late).error as { code?: string })?.code, 'scope_mismatch', 'an older viewer does not start receiving a share that was replaced meanwhile');
    assert.deepEqual((await older.req('mediaInventory')).result?.consumers, []);
    await tick();
    const seen = (events: RpcMsg[]) => events.flatMap(e => e.event === 'producer' || e.event === 'producerClosed' ? [[e.event, e.data?.id, e.data?.replaces]] : []);
    assert.deepEqual(seen(modern.events), [['producer', second.id, first.id]]);
    assert.deepEqual(seen(older.events), [['producerClosed', first.id, undefined], ['producer', second.id, undefined]]);
    const joiner = await connectPeer('joiner', ['subscribe'], { codecNegotiation: 1, producerReplacement: 1, recvRtpCapabilities: routerCaps });
    const listed = JSON.stringify([joiner.joined.producers, joiner.events]);
    assert.ok(listed.includes(second.id) && !listed.includes(first.id), 'someone who joins during the change sees only the successor');
    await alice.req('closeProducer', { producerId: second.id });
    await tick(4_200);
    const kept = (await alice.req('mediaInventory')).result?.producers as { id: string; source: string }[];
    assert.deepEqual(kept.find(p => p.id === first.id), { id: first.id, kind: 'video', source: 'screen' }, 'a share outlives a replacement that its presenter withdrew');
    for (const producerId of [first.id, micProd.id]) await alice.req('closeProducer', { producerId });
    for (const peer of [modern, older, joiner]) await peer.req('leave');
    await tick(); alice.events.length = 0;

    const originalCall = app.store.call.bind(app.store), session = String(alice.joined.session); let captureId = '';
    app.store.call = (async (method: string, body: unknown, onTiming?: (timing: unknown) => void) => {
      if (method === 'transcription-start') { captureId = typeof body === 'object' && body !== null && 'run' in body && typeof body.run === 'string' ? body.run : ''; return { capture: captureId, state: 'capturing', started_ms: Date.now(), max_ms: 14_400_000 }; }
      if (method === 'transcription-touch' || method === 'transcription-stop') return { capture: captureId, state: method === 'transcription-stop' ? 'stopped' : 'capturing', started_ms: Date.now(), max_ms: 14_400_000 };
      if (method === 'recording-status') return { ready: true };
      if (method === 'recording-attach' || method === 'recording-verify') return { capture: captureId, project: fixture.alpha.id, room, session, remaining_ms: 30_000 };
      return originalCall(method, body, onTiming);
    }) as typeof app.store.call;

    assert.ok((await alice.req('toggleCapture', { enabled: true, outputs: { video: true, transcription: false } })).result);
    const recWs = new WebSocket(`ws://127.0.0.1:${port}/signal`, { headers: { 'x-flock-recorder-run': captureId, 'x-flock-recorder-attempt': 'a'.repeat(32), 'x-flock-recorder-credential': 'b'.repeat(64) } });
    sockets.push(recWs); await once(recWs, 'open'); const recAsk = wsAsk(recWs); assert.equal(recWs.extensions, '');
    assert.equal((await recAsk('snapshot', { rtpCapabilities: routerCaps })).result?.version, 1);
    await tick(); assert.equal(alice.events.filter(e => e.event === 'producerDemand' && e.data?.producerId === videoProd.id).at(-1)?.data?.spatialLayer, 2);
    const vp9 = ((alice.joined.rtpCapabilities as mediasoup.types.RtpCapabilities).codecs ?? []).find(c => c.mimeType === 'video/VP9')!;
    const vp9Prod = (await alice.req('produce', { transportId: sendT.id, kind: 'video', source: 'screen', rtpParameters: { codecs: [{ mimeType: vp9.mimeType, payloadType: vp9.preferredPayloadType, clockRate: vp9.clockRate, parameters: vp9.parameters }], encodings: [{ ssrc: 44401 }], rtcp: { cname: 'v-44401' } } })).result as { id: string };
    const recTr = await recAsk('transport', { publication: vp9Prod.id });
    assert.equal((await recAsk('consume', { transport: recTr.result?.id, publication: vp9Prod.id, rtpCapabilities: vp8OnlyCaps })).error, 'codec_unsupported');
    await expectRoomCodecs(alice, ['video/VP8']);
    const erin = await connectPeer('erin', ['subscribe'], { codecNegotiation: 1, recvRtpCapabilities: vp8OnlyCaps });
    const erinRecv = (await erin.req('createTransport', { direction: 'recv' })).result as { id: string };
    assert.equal(((await erin.req('consume', { transportId: erinRecv.id, producerId: vp9Prod.id, rtpCapabilities: vp8OnlyCaps })).error as { code?: string })?.code, 'policy_paused');
    await erin.req('leave');
    recWs.close(); await once(recWs, 'close'); await expectRoomCodecs(alice, fullVideo);
  } finally { release(); for (const ws of sockets) ws.terminate(); await app.close(); mediasoup.observer.off('newworker', watchWorker); }
});
