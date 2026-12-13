import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/index.js';

class FakeTrack extends EventTarget {
  readyState = 'live'; enabled = true; stops = 0; contentHint = '';
  constructor(readonly kind: 'audio' | 'video', readonly deviceId = 'dev-1') { super(); }
  stop() { this.stops++; this.readyState = 'ended'; }
  getSettings() { return {deviceId: this.deviceId}; }
}
type FakeProducer = {id: string; kind: 'audio' | 'video'; track: FakeTrack; paused: boolean; closed: boolean; pause(): void; resume(): void; close(): void; replaceTrack(o: {track: FakeTrack}): Promise<void>; on(): void};
type CallInternals = {
  generation: number;
  publications: Map<string, FakeProducer>;
  subscriptions: Promise<void>;
  subscribe(id: string, connection: string, kind: string): void;
  createMediaDevice: () => Promise<{load(): Promise<void>; createSendTransport(): unknown}>;
  transports: {prepare: (...args: unknown[]) => Promise<void>; receive: () => unknown; rtpCapabilities: unknown};
};
const internals = (call: Call): CallInternals => call as never;
const makeProducer = (track: FakeTrack, id: string): FakeProducer => ({
  id, kind: track.kind, track, paused: false, closed: false,
  pause() { this.paused = true; }, resume() { this.paused = false; }, close() { this.closed = true; },
  async replaceTrack({track: next}) { this.track = next; }, on() {},
});
async function attachSend(call: Call, onProduce?: (opts: {encodings?: unknown[]}) => void, id = 'p') {
  let seq = 0;
  const send = Object.assign(new EventEmitter(), {
    id: 'send', direction: 'send', observer: new EventEmitter(),
    produce: async (opts: {track: FakeTrack; encodings?: unknown[]}) => { onProduce?.(opts); return makeProducer(opts.track, `${id}-${++seq}`); },
    close() { this.observer.emit('close'); },
  });
  internals(call).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => send});
  await internals(call).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'publish_video', 'publish_screen']), {iceServers: []}, internals(call).generation);
}
test('setMuted soft-mutes without closing producer and preserves mute across reconnect', async t => {
  const rpcs: Array<[string, unknown]> = [];
  const call = new Call();
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [new FakeTrack('audio')]})}}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  Reflect.set(call, 'state', 'joined');
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => { rpcs.push([m, d]); return {}; }) as never);
  await attachSend(call, undefined, 'mic');
  await call.publish('mic');
  const p1 = internals(call).publications.get('mic')!;
  await call.setMuted('mic', true);
  assert.deepEqual([p1.track.enabled, p1.paused, p1.closed, p1.track.stops, call.isMuted('mic')], [false, true, false, 0, true]);
  assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-1'}]);
  await call.setMuted('mic', false);
  assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic')], [true, false, false]);
  assert.deepEqual(rpcs.at(-1), ['resumeProducer', {producerId: 'mic-1'}]);
  await call.setMuted('mic', true);
  internals(call).publications.clear();
  await call.publish('mic');
  const p2 = internals(call).publications.get('mic')!;
  assert.deepEqual([p2.track.enabled, p2.paused], [false, true]);
  assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-2'}]);
});
test('preview parity, deviceStorage persistence + ideal fallback, and opt-in screen audio/simulcast', async t => {
  const stored = new Map<string, string>(), gum: MediaStreamConstraints[] = [], gdm: DisplayMediaStreamOptions[] = [], encodings: unknown[] = [];
  const screenAudio = new FakeTrack('audio'), prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {
    enumerateDevices: async () => [{deviceId: 'cam-1', kind: 'videoinput'}],
    getUserMedia: async (c: MediaStreamConstraints) => { gum.push(c); return {getTracks: () => [new FakeTrack('video', 'cam-1')]}; },
    getDisplayMedia: async (c: DisplayMediaStreamOptions) => { gdm.push(c); return {getTracks: () => c.audio ? [new FakeTrack('video'), screenAudio] : [new FakeTrack('video')]}; },
  }}});
  const call = new Call({deviceStorage: {get: s => stored.get(s), set: (s, id) => { stored.set(s, id); }}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  t.mock.method(call as never, 'request' as never, (async () => ({})) as never);
  await call.preview('camera');
  assert.deepEqual(gum[0]?.video, {width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 30, max: 30}});
  call.releasePreview(); Reflect.set(call, 'state', 'joined');
  await attachSend(call, opts => encodings.push(opts.encodings));
  await call.publish('camera');
  const camVideo = gum[1]?.video;
  assert.deepEqual(typeof camVideo === 'object' && camVideo !== null ? camVideo.deviceId : undefined, {ideal: 'cam-1'});
  assert.equal((encodings[0] as Array<{scalabilityMode?: string}>).every(e => e.scalabilityMode === 'L1T3'), true);
  await call.replaceInput('camera', 'cam-2'); assert.equal(stored.get('camera'), 'cam-2');
  await call.publish('screen'); assert.equal('audio' in gdm[0]!, false); assert.equal((encodings[1] as unknown[]).length, 1);
  await call.unpublish('screen'); await call.publish('screen', {audio: true, simulcast: true});
  assert.deepEqual([gdm[1]?.audio, (encodings[2] as unknown[]).length], [true, 2]);
  await call.unpublish('screen'); assert.equal(screenAudio.stops, 1);
});
test('batched resume collapses concurrent resumes and join awaits preloadMedia for eagerTransports', async t => {
  const call = new Call(), resumePayloads: unknown[] = [];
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
  const cold = new Call(); let joinData: {eagerTransports?: string[]} | undefined; Reflect.set(cold, 'state', 'connected');
  t.mock.method(cold, 'preloadMedia', (async () => { await Promise.resolve(); Reflect.set(cold, 'detectedHandlerName', 'Chrome111'); }) as never);
  t.mock.method(cold as never, 'request' as never, (async (m: string, d: unknown) => m === 'join' ? (joinData = d as {eagerTransports?: string[]}, {connection: 'me', expires_at: 9999999999, rtpCapabilities: {}, actions: [], session: 's', incarnation: 1}) : {}) as never);
  await cold.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1});
  assert.deepEqual(joinData?.eagerTransports, ['send', 'recv']);
  await cold.leave(); await call.leave();
});
