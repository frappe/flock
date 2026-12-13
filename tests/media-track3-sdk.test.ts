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
  generation: number; recovering: boolean; dirtyMute: Set<string>;
  publications: Map<string, FakeProducer>; subscriptions: Promise<void>;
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
      const reply = await new Promise<{id?: string}>((resolve, reject) =>
        send.listenerCount('produce') ? send.emit('produce', {kind: opts.track.kind, rtpParameters: {}, appData: opts.appData ?? {}}, resolve, reject) : resolve({id: `${id}-${++seq}`}),
      );
      return makeProducer(opts.track, reply?.id || `${id}-${++seq}`);
    },
    close() { this.closed = true; this.observer.emit('close'); },
  });
  internals(call).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => send});
  await internals(call).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'publish_video', 'publish_screen']), {iceServers: []}, internals(call).generation);
}
test('setMuted soft-mutes, serializes overlapping toggles, replays dirty mute, publishes paused, and preserves across recovery', async t => {
  const rpcs: Array<[string, unknown]> = [];
  let failPause = false, prodSeq = 0, releasePause: (() => void) | undefined, trackEnabledAtCall = true;
  const call = new Call();
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [new FakeTrack('audio')]})}}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  Reflect.set(call, 'state', 'joined');
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => {
    rpcs.push([m, d]);
    if (m === 'pauseProducer' && releasePause) await new Promise<void>(r => { const prev = releasePause; releasePause = () => { prev?.(); r(); }; });
    if (m === 'pauseProducer' && failPause) throw new Error('offline');
    return m === 'produce' ? {id: `mic-${++prodSeq}`} : {};
  }) as never);
  t.mock.method(call as never, 'sendSignalRequest' as never, (async (m: string, d: unknown) => (rpcs.push([m, d]), m === 'mediaInventory' ? {producers: [{id: 'mic-1'}], consumers: []} : {})) as never);
  await attachSend(call, opts => { trackEnabledAtCall = opts.trackEnabledAtCall; }, 'mic');
  await call.publish('mic');
  const p1 = internals(call).publications.get('mic')!;
  await call.setMuted('mic', true);
  assert.deepEqual([p1.track.enabled, p1.paused, p1.closed, p1.track.stops, call.isMuted('mic'), rpcs.at(-1)], [false, true, false, 0, true, ['pauseProducer', {producerId: 'mic-1'}]]);
  await call.setMuted('mic', false);
  assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic'), rpcs.at(-1)], [true, false, false, ['resumeProducer', {producerId: 'mic-1'}]]);
  rpcs.length = 0; releasePause = () => {};
  const muteP = call.setMuted('mic', true);
  await Promise.resolve(); await Promise.resolve();
  const unmuteP = call.setMuted('mic', false);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(rpcs.map(([m]) => m), ['pauseProducer']);
  releasePause(); releasePause = undefined;
  await Promise.all([muteP, unmuteP]);
  assert.deepEqual([rpcs.map(([m]) => m), p1.paused, call.isMuted('mic'), internals(call).dirtyMute.has('mic')], [['pauseProducer', 'resumeProducer'], false, false, false]);
  failPause = true;
  await assert.rejects(call.setMuted('mic', true), /offline/);
  assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic')], [false, true, true]);
  failPause = false; Reflect.set(call, 'socket', {readyState: WebSocket.OPEN, close() {}});
  await internals(call).reconcileInventory();
  assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-1'}]);
  Reflect.set(call, 'socket', undefined); internals(call).publications.clear(); rpcs.length = 0;
  await call.publish('mic');
  const p2 = internals(call).publications.get('mic')!;
  assert.deepEqual([trackEnabledAtCall, p2.track.enabled, p2.paused, (rpcs.find(([m]) => m === 'produce')?.[1] as {paused?: boolean})?.paused, rpcs.some(([m]) => m === 'pauseProducer')], [false, false, true, true, false]);
  internals(call).recovering = true; internals(call).dispose(); assert.equal(call.isMuted('mic'), true);
  internals(call).recovering = false; internals(call).dispose(); assert.equal(call.isMuted('mic'), false);
});
test('preview parity, deviceStorage persistence, L1T3 Chromium vs Firefox120 camera & screen simulcast', async t => {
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
  await call.unpublish('camera'); Reflect.set(call, 'detectedHandlerName', 'Firefox120');
  await call.publish('camera');
  assert.deepEqual([(encodings[1] as unknown[]).length, (encodings[1] as Array<{scalabilityMode?: string}>).every(e => !('scalabilityMode' in e))], [3, true]);
  await call.publish('screen'); assert.equal('audio' in gdm[0]!, false); assert.deepEqual(encodings[2], [{maxBitrate: 4000000}]);
  await call.unpublish('screen'); await call.publish('screen', {simulcast: true});
  const fxScreen = encodings[3] as Array<{scalabilityMode?: string}>;
  assert.deepEqual(['audio' in gdm[1]!, fxScreen.length, fxScreen.every(e => !('scalabilityMode' in e))], [false, 2, true]);
});
test('registerPublications, resume batching, preloadMedia cap, in-flight lobbyWake, and TransportLifecycle cleanup', async t => {
  const call = new Call(), resumePayloads: unknown[] = [];
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic', paused: true}]);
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

  const slow = new Call(); let slowTimeout = 0, slowJoinData: {eagerTransports?: string[]} | undefined, lobbyCalls = 0;
  Reflect.set(slow, 'state', 'connected');
  t.mock.method(slow, 'preloadMedia', (() => new Promise(() => {})) as never);
  t.mock.method(slow as never, 'request' as never, (async (m: string, d: unknown, ms?: number) => {
    if (m === 'enterLobby') return ++lobbyCalls === 1 ? (Reflect.set(slow, 'lobbyWakePending', true), {status: 'waiting', role: 'guest'}) : {status: 'admitted', role: 'guest'};
    if (m === 'join') { slowTimeout = ms ?? 0; slowJoinData = d as {eagerTransports?: string[]}; return {connection: 'me', expires_at: 9999999999, rtpCapabilities: {}, actions: [], session: 's', incarnation: 1}; }
    return {};
  }) as never);
  const t0 = performance.now();
  await slow.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1, lobbyProtocol: 1});
  assert.deepEqual([performance.now() - t0 < 1000, lobbyCalls, slowJoinData?.eagerTransports, slowTimeout > 2800], [true, 2, undefined, true]);

  for (const [shouldFail, current] of [[true, true], [false, false]] as const) {
    const closed: string[] = []; let txSeq = 0;
    const lifecycle = new TransportLifecycle({
      createDevice: async () => { if (shouldFail) throw new Error('load_failed'); return {loaded: true, handlerName: 'Chrome111', rtpCapabilities: {}} as never; },
      isCurrent: () => current, obsoleteSetup: () => new Error('obsolete'), recordPhase: () => {},
      request: async (method, data) => method === 'createTransport'
        ? {id: `tx-${++txSeq}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {}}
        : (method === 'closeTransport' && closed.push((data as {transportId: string}).transportId), {}),
    });
    await assert.rejects(lifecycle.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'subscribe']), {iceServers: []}, 1), shouldFail ? /load_failed/ : /obsolete/);
    assert.deepEqual(closed.sort(), ['tx-1', 'tx-2']);
  }
  await slow.leave(); await cold.leave(); await call.leave();
});
