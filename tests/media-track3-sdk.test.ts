import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/index.js';
import {TransportLifecycle} from '../packages/core/src/transport-lifecycle.js';

class FakeTrack extends EventTarget {
  readyState = 'live'; enabled = true; stops = 0; contentHint = '';
  constructor(readonly kind: 'audio' | 'video', readonly deviceId = 'dev-1') { super(); }
  stop() { this.stops++; this.readyState = 'ended'; }
  getSettings() { return {deviceId: this.deviceId}; }
}
type FakeProducer = {id: string; kind: 'audio' | 'video'; track: FakeTrack; paused: boolean; closed: boolean; pause(): void; resume(): void; close(): void; replaceTrack(o: {track: FakeTrack}): Promise<void>; on(): void};
type CallInternals = {
  generation: number;
  recovering: boolean;
  publications: Map<string, FakeProducer>;
  subscriptions: Promise<void>;
  subscribe(id: string, connection: string, kind: string): void;
  registerPublications(rows: unknown[], replace?: boolean): void;
  reconcileInventory(...args: unknown[]): Promise<void>;
  dispose(reason?: Error): void;
  createMediaDevice: () => Promise<{load(): Promise<void>; createSendTransport(): unknown}>;
  transports: {prepare: (...args: unknown[]) => Promise<void>; receive: () => unknown; rtpCapabilities: unknown};
};
const internals = (call: Call): CallInternals => call as never;
const makeProducer = (track: FakeTrack, id: string): FakeProducer => ({
  id, kind: track.kind, track, paused: false, closed: false,
  pause() { this.paused = true; }, resume() { this.paused = false; }, close() { this.closed = true; },
  async replaceTrack({track: next}) { this.track = next; }, on() {},
});
async function attachSend(call: Call, onProduce?: (opts: {encodings?: unknown[]; trackEnabledAtCall: boolean}) => void, id = 'p') {
  let seq = 0;
  const send = Object.assign(new EventEmitter(), {
    id: 'send', direction: 'send', closed: false, observer: new EventEmitter(),
    produce: async (opts: {track: FakeTrack; encodings?: unknown[]; appData?: Record<string, unknown>}) => {
      onProduce?.({encodings: opts.encodings, trackEnabledAtCall: opts.track.enabled});
      const reply = await new Promise<{id?: string}>((resolve, reject) => {
        if (send.listenerCount('produce')) {
          send.emit('produce', {kind: opts.track.kind, rtpParameters: {}, appData: opts.appData ?? {}}, resolve, reject);
        } else {
          resolve({id: `${id}-${++seq}`});
        }
      });
      return makeProducer(opts.track, reply?.id || `${id}-${++seq}`);
    },
    close() { this.closed = true; this.observer.emit('close'); },
  });
  internals(call).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => send});
  await internals(call).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'publish_video', 'publish_screen']), {iceServers: []}, internals(call).generation);
}
test('setMuted soft-mutes, replays dirty mute on resume, publishes paused while muted, and preserves across recovering dispose', async t => {
  const rpcs: Array<[string, unknown]> = [];
  let failPause = false, prodSeq = 0;
  const call = new Call();
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [new FakeTrack('audio')]})}}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  Reflect.set(call, 'state', 'joined');
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => {
    rpcs.push([m, d]);
    if (m === 'pauseProducer' && failPause) throw new Error('offline');
    if (m === 'produce') return {id: `mic-${++prodSeq}`};
    return {};
  }) as never);
  t.mock.method(call as never, 'sendSignalRequest' as never, (async (m: string, d: unknown) => {
    rpcs.push([m, d]);
    if (m === 'mediaInventory') return {producers: [{id: 'mic-1'}], consumers: []};
    return {};
  }) as never);
  let trackEnabledAtCall = true;
  await attachSend(call, opts => { trackEnabledAtCall = opts.trackEnabledAtCall; }, 'mic');
  await call.publish('mic');
  const p1 = internals(call).publications.get('mic')!;
  await call.setMuted('mic', true);
  assert.deepEqual([p1.track.enabled, p1.paused, p1.closed, p1.track.stops, call.isMuted('mic')], [false, true, false, 0, true]);
  assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-1'}]);
  await call.setMuted('mic', false);
  assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic')], [true, false, false]);
  assert.deepEqual(rpcs.at(-1), ['resumeProducer', {producerId: 'mic-1'}]);
  failPause = true;
  await assert.rejects(call.setMuted('mic', true), /offline/);
  assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic')], [false, true, true]);
  failPause = false;
  Reflect.set(call, 'socket', {readyState: WebSocket.OPEN, close() {}});
  await internals(call).reconcileInventory();
  assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-1'}]);
  Reflect.set(call, 'socket', undefined);
  internals(call).publications.clear();
  rpcs.length = 0;
  await call.publish('mic');
  const p2 = internals(call).publications.get('mic')!;
  assert.deepEqual([trackEnabledAtCall, p2.track.enabled, p2.paused], [false, false, true]);
  const produceCall = rpcs.find(([m]) => m === 'produce');
  assert.equal((produceCall?.[1] as {paused?: boolean})?.paused, true);
  assert.equal(rpcs.some(([m]) => m === 'pauseProducer'), false);
  internals(call).recovering = true;
  internals(call).dispose();
  assert.equal(call.isMuted('mic'), true);
  internals(call).recovering = false;
  internals(call).dispose();
  assert.equal(call.isMuted('mic'), false);
});
test('preview parity, deviceStorage persistence, L1T3 Chromium vs Firefox120, and screen simulcast', async t => {
  const stored = new Map<string, string>(), gum: MediaStreamConstraints[] = [], gdm: DisplayMediaStreamOptions[] = [], encodings: unknown[] = [];
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {
    enumerateDevices: async () => [{deviceId: 'cam-1', kind: 'videoinput'}],
    getUserMedia: async (c: MediaStreamConstraints) => { gum.push(c); return {getTracks: () => [new FakeTrack('video', 'cam-1')]}; },
    getDisplayMedia: async (c: DisplayMediaStreamOptions) => { gdm.push(c); return {getTracks: () => [new FakeTrack('video')]}; },
  }}});
  const call = new Call({deviceStorage: {get: s => stored.get(s), set: (s, id) => { stored.set(s, id); }}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  t.mock.method(call as never, 'request' as never, (async () => ({id: 'p-1'})) as never);
  await call.preview('camera');
  assert.deepEqual(gum[0]?.video, {width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 30, max: 30}});
  call.releasePreview(); Reflect.set(call, 'state', 'joined');
  await attachSend(call, opts => encodings.push(opts.encodings));
  await call.publish('camera');
  const camVideo = gum[1]?.video;
  assert.deepEqual(typeof camVideo === 'object' && camVideo !== null ? camVideo.deviceId : undefined, {ideal: 'cam-1'});
  assert.equal((encodings[0] as Array<{scalabilityMode?: string}>).every(e => e.scalabilityMode === 'L1T3'), true);
  await call.replaceInput('camera', 'cam-2'); assert.equal(stored.get('camera'), 'cam-2');
  await call.unpublish('camera');
  Reflect.set(call, 'detectedHandlerName', 'Firefox120');
  await call.publish('camera');
  assert.equal((encodings[1] as Array<{scalabilityMode?: string}>).length, 3);
  assert.equal((encodings[1] as Array<{scalabilityMode?: string}>).every(e => !('scalabilityMode' in e)), true);
  await call.publish('screen'); assert.equal('audio' in gdm[0]!, false); assert.deepEqual(encodings[2], [{maxBitrate: 4000000}]);
  await call.unpublish('screen'); await call.publish('screen', {simulcast: true});
  assert.equal('audio' in gdm[1]!, false); assert.equal((encodings[3] as unknown[]).length, 2);
});
test('registerPublications clears stale paused on replace, resume batches chunk at 64, slow preloadMedia caps at 200ms, and TransportLifecycle closes early transports on load failure', async t => {
  const call = new Call(), resumePayloads: unknown[] = [];
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic', paused: true}]);
  assert.equal(call.getPublications()[0]?.paused, true);
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic'}], false);
  assert.equal(call.getPublications()[0]?.paused, true);
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic'}], true);
  assert.equal(call.getPublications()[0]?.paused, false);

  Reflect.set(call, 'state', 'joined'); Reflect.set(call, 'actions', new Set(['subscribe']));
  const recv = {id: 'recv', closed: false, consume: async (o: {id: string}) => ({id: o.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}})};
  t.mock.method(internals(call).transports, 'receive', () => recv);
  t.mock.getter(internals(call).transports, 'rtpCapabilities', () => ({}));
  let seq = 0;
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => m === 'consume' ? {id: `c-${++seq}`, producerId: (d as {producerId: string}).producerId, kind: 'audio', rtpParameters: {}} : (m === 'resume' && resumePayloads.push(d), {})) as never);
  internals(call).subscribe.call(call, 'p1', 'r1', 'audio'); internals(call).subscribe.call(call, 'p2', 'r2', 'audio');
  await internals(call).subscriptions; assert.deepEqual(resumePayloads, [{consumerIds: ['c-1', 'c-2']}]);
  resumePayloads.length = 0; internals(call).subscribe.call(call, 'p3', 'r3', 'audio');
  await internals(call).subscriptions; assert.deepEqual(resumePayloads, [{consumerId: 'c-3'}]);
  resumePayloads.length = 0;
  for (let i = 0; i < 70; i++) internals(call).subscribe.call(call, `bulk-${i}`, `r-${i}`, 'audio');
  await internals(call).subscriptions;
  assert.deepEqual(resumePayloads.map(p => (p as {consumerIds?: string[]}).consumerIds?.length ?? 1), [64, 6]);

  const cold = new Call(); let joinData: {eagerTransports?: string[]} | undefined; Reflect.set(cold, 'state', 'connected');
  t.mock.method(cold, 'preloadMedia', (async () => { await Promise.resolve(); Reflect.set(cold, 'detectedHandlerName', 'Chrome111'); }) as never);
  t.mock.method(cold as never, 'request' as never, (async (m: string, d: unknown) => m === 'join' ? (joinData = d as {eagerTransports?: string[]}, {connection: 'me', expires_at: 9999999999, rtpCapabilities: {}, actions: [], session: 's', incarnation: 1}) : {}) as never);
  await cold.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1});
  assert.deepEqual(joinData?.eagerTransports, ['send', 'recv']);

  const slow = new Call(); let slowTimeout = 0; let slowJoinData: {eagerTransports?: string[]} | undefined;
  Reflect.set(slow, 'state', 'connected');
  t.mock.method(slow, 'preloadMedia', (() => new Promise(() => {})) as never);
  t.mock.method(slow as never, 'request' as never, (async (m: string, d: unknown, ms?: number) => {
    if (m === 'join') { slowTimeout = ms ?? 0; slowJoinData = d as {eagerTransports?: string[]}; return {connection: 'me', expires_at: 9999999999, rtpCapabilities: {}, actions: [], session: 's', incarnation: 1}; }
    return {};
  }) as never);
  const t0 = performance.now();
  await slow.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1});
  assert.ok(performance.now() - t0 < 1000);
  assert.equal(slowJoinData?.eagerTransports, undefined);
  assert.ok(slowTimeout > 2800);

  const closedTransports: string[] = [];
  let txSeq = 0;
  const lifecycle = new TransportLifecycle({
    createDevice: async () => { throw new Error('load_failed'); },
    isCurrent: () => true,
    obsoleteSetup: () => new Error('obsolete'),
    recordPhase: () => {},
    request: async (method, data) => {
      if (method === 'createTransport') return {id: `tx-${++txSeq}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {}};
      if (method === 'closeTransport') closedTransports.push((data as {transportId: string}).transportId);
      return {};
    },
  });
  await assert.rejects(lifecycle.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'subscribe']), {iceServers: []}, 1), /load_failed/);
  assert.deepEqual(closedTransports.sort(), ['tx-1', 'tx-2']);

  await slow.leave(); await cold.leave(); await call.leave();
});
