import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/index.js';
import {TransportLifecycle} from '../packages/core/src/transport-lifecycle.js';
import {applySvcSenderDemand, applyVideoSenderDemand, isSpatialSvcProducer, receivableCapabilities, selectVideoPublishPlan} from '../packages/core/src/video-codecs.js';
class FakeTrack extends EventTarget {
  readyState = 'live'; enabled = true; stops = 0; contentHint = '';
  constructor(readonly kind: 'audio' | 'video', readonly deviceId = 'dev-1') { super(); }
  stop() { this.stops++; this.readyState = 'ended'; }
  getSettings() { return {deviceId: this.deviceId}; }
}
type FakeProducer = {id: string; kind: 'audio' | 'video'; track: FakeTrack; paused: boolean; closed: boolean; rtpParameters: {codecs?: Array<{mimeType: string}>; encodings?: Array<{scalabilityMode?: string}>}; rtpSender?: {getParameters(): RTCRtpSendParameters; setParameters(p: RTCRtpSendParameters): Promise<void>}; pause(): void; resume(): void; close(): void; replaceTrack(o: {track: FakeTrack}): Promise<void>; on(): void};
type CallInternals = {
  generation: number; recovering: boolean; screenSimulcastActive: boolean; dirtyMute: Set<string>; publications: Map<string, FakeProducer>; retained: Map<string, FakeTrack>; codecSwitches: Set<string>; subscriptions: Promise<void>;
  subscribe(id: string, connection: string, kind: string): void; registerPublications(rows: unknown[], replace?: boolean): void; reconcileInventory(...args: unknown[]): Promise<void>; dispose(reason?: Error): void;
  applyRoomCodecs(codecs: unknown, generation: number, reconcile: boolean): void;
  createMediaDevice: () => Promise<{load(): Promise<void>; createSendTransport(): unknown; sendRtpCapabilities?: unknown}>; transports: {prepare: (...args: unknown[]) => Promise<void>; receive: () => unknown; rtpCapabilities: unknown};
};
const internals = (call: Call): CallInternals => call as never;
async function attachSend(call: Call, onProduce?: (opts: {codecOptions?: {opusPtime?: number}; encodings?: unknown[]; codec?: {mimeType?: string}; trackEnabledAtCall: boolean; contentHint: string}) => void, id = 'p', sendRtpCapabilities?: unknown, onSetParams?: (params: RTCRtpSendParameters) => void) {
  let seq = 0;
  const send = Object.assign(new EventEmitter(), {
    id: 'send', direction: 'send', closed: false, observer: new EventEmitter(), close() { this.closed = true; this.observer.emit('close'); },
    produce: async (opts: {track: FakeTrack; codecOptions?: {opusPtime?: number}; encodings?: Array<{scalabilityMode?: string}>; codec?: {mimeType?: string}; appData?: Record<string, unknown>}): Promise<FakeProducer> => {
      onProduce?.({codecOptions: opts.codecOptions, encodings: opts.encodings, codec: opts.codec, trackEnabledAtCall: opts.track.enabled, contentHint: opts.track.contentHint});
      const reply = await new Promise<{id?: string}>((resolve, reject) => send.listenerCount('produce') ? send.emit('produce', {kind: opts.track.kind, rtpParameters: {}, appData: opts.appData ?? {}}, resolve, reject) : resolve({id: `${id}-${++seq}`}));
      const senderParams: RTCRtpSendParameters = {transactionId: '1', codecs: [], headerExtensions: [], rtcp: {}, encodings: (opts.encodings ?? [{}]).map(e => ({active: true, ...e}))};
      const mimeType = opts.codec?.mimeType ?? (opts.track.kind === 'video' ? 'video/VP8' : 'audio/opus');
      const p: FakeProducer = {id: reply?.id || `${id}-${++seq}`, kind: opts.track.kind, track: opts.track, paused: false, closed: false, rtpParameters: {codecs: [{mimeType}], encodings: opts.encodings}, rtpSender: {getParameters: () => senderParams, setParameters: async next => { Object.assign(senderParams, next); onSetParams?.(next); }}, pause() { p.paused = true; }, resume() { p.paused = false; }, close() { p.closed = true; }, async replaceTrack({track: next}) { p.track = next; }, on() {}}; return p;
    },
  });
  internals(call).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => send, sendRtpCapabilities});
  await internals(call).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'publish_video', 'publish_screen']), {iceServers: []}, internals(call).generation);
}
test('setMuted soft-mutes, serializes overlapping toggles, replays dirty mute, publishes paused, and preserves across recovery', async t => {
  const rpcs: Array<[string, unknown]> = [], call = new Call(), prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  let failPause = false, prodSeq = 0, releasePause: (() => void) | undefined, trackEnabledAtCall = true;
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
  await attachSend(call, opts => { assert.equal(opts.codecOptions?.opusPtime, 40); trackEnabledAtCall = opts.trackEnabledAtCall; }, 'mic'); await call.publish('mic'); const p1 = internals(call).publications.get('mic')!;
  await call.setMuted('mic', true); assert.deepEqual([p1.track.enabled, p1.paused, p1.closed, p1.track.stops, call.isMuted('mic'), rpcs.at(-1)], [false, true, false, 0, true, ['pauseProducer', {producerId: 'mic-1'}]]);
  await call.setMuted('mic', false); assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic'), rpcs.at(-1)], [true, false, false, ['resumeProducer', {producerId: 'mic-1'}]]);
  rpcs.length = 0; releasePause = () => {};
  const muteP = call.setMuted('mic', true); await Promise.resolve(); await Promise.resolve();
  const unmuteP = call.setMuted('mic', false); await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(rpcs.map(([m]) => m), ['pauseProducer']);
  releasePause(); releasePause = undefined; await Promise.all([muteP, unmuteP]);
  assert.deepEqual([rpcs.map(([m]) => m), p1.paused, call.isMuted('mic'), internals(call).dirtyMute.has('mic')], [['pauseProducer', 'resumeProducer'], false, false, false]);
  failPause = true; await assert.rejects(call.setMuted('mic', true), /offline/); assert.deepEqual([p1.track.enabled, p1.paused, call.isMuted('mic')], [false, true, true]);
  failPause = false; Reflect.set(call, 'socket', {readyState: WebSocket.OPEN, close() {}}); await internals(call).reconcileInventory(); assert.deepEqual(rpcs.at(-1), ['pauseProducer', {producerId: 'mic-1'}]);
  Reflect.set(call, 'socket', undefined); internals(call).publications.clear(); rpcs.length = 0; await call.publish('mic'); const p2 = internals(call).publications.get('mic')!;
  assert.deepEqual([trackEnabledAtCall, p2.track.enabled, p2.paused, (rpcs.find(([m]) => m === 'produce')?.[1] as {paused?: boolean})?.paused, rpcs.some(([m]) => m === 'pauseProducer')], [false, false, true, true, false]);
  internals(call).recovering = true; internals(call).dispose(); assert.equal(call.isMuted('mic'), true);
  internals(call).recovering = false; internals(call).dispose(); assert.equal(call.isMuted('mic'), false);
});
test('preview parity, deviceStorage persistence, L1T3 Chromium vs Firefox120 camera & screen simulcast', async t => {
  const stored = new Map<string, string>(), gum: MediaStreamConstraints[] = [], gdm: DisplayMediaStreamOptions[] = [], encodings: unknown[] = [], prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {
    enumerateDevices: async () => [{deviceId: 'cam-1', kind: 'videoinput'}],
    getUserMedia: async (c: MediaStreamConstraints) => (gum.push(c), {getTracks: () => [new FakeTrack('video', 'cam-1')]}),
    getDisplayMedia: async (c: DisplayMediaStreamOptions) => (gdm.push(c), {getTracks: () => [new FakeTrack('video')]}),
  }}});
  const call = new Call({deviceStorage: {get: s => stored.get(s), set: (s, id) => { stored.set(s, id); }}});
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); await call.leave(); });
  t.mock.method(call as never, 'request' as never, (async () => ({id: 'p-1'})) as never);
  await call.preview('camera'); assert.deepEqual(gum[0]?.video, {width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 30, max: 30}});
  call.releasePreview(); Reflect.set(call, 'state', 'joined'); await attachSend(call, opts => encodings.push(opts.encodings));
  await call.publish('camera'); const camVideo = gum[1]?.video;
  assert.deepEqual([typeof camVideo === 'object' && camVideo !== null ? camVideo.deviceId : undefined, (encodings[0] as Array<{scalabilityMode?: string}>).every(e => e.scalabilityMode === 'L1T3')], [{ideal: 'cam-1'}, true]);
  await call.replaceInput('camera', 'cam-2'); assert.equal(stored.get('camera'), 'cam-2');
  await call.unpublish('camera'); Reflect.set(call, 'detectedHandlerName', 'Firefox120'); await call.publish('camera');
  assert.deepEqual([(encodings[1] as unknown[]).length, (encodings[1] as Array<{scalabilityMode?: string}>).every(e => !('scalabilityMode' in e))], [3, true]);
  await call.publish('screen'); assert.deepEqual(['audio' in gdm[0]!, encodings[2]], [false, [{maxBitrate: 4000000}]]);
  await call.unpublish('screen'); await call.publish('screen', {simulcast: true}); const fxScreen = encodings[3] as Array<{scalabilityMode?: string}>;
  assert.deepEqual(['audio' in gdm[1]!, fxScreen.length, fxScreen.every(e => !('scalabilityMode' in e))], [false, 2, true]);
});
test('registerPublications, resume batching, preloadMedia cap, in-flight lobbyWake, and TransportLifecycle cleanup', async t => {
  const call = new Call(), resumePayloads: unknown[] = [], joinedReply = {connection: 'me', expires_in: 300, rtpCapabilities: {}, actions: [], session: 's', incarnation: 1};
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic', paused: true}]);
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic'}], false); assert.equal(call.getPublications()[0]?.paused, true);
  internals(call).registerPublications([{id: 'pub-1', kind: 'audio', source: 'mic'}], true); assert.equal(call.getPublications()[0]?.paused, false);
  Reflect.set(call, 'state', 'joined'); Reflect.set(call, 'actions', new Set(['subscribe']));
  const recv = {id: 'recv', closed: false, consume: async (o: {id: string}) => ({id: o.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}})};
  t.mock.method(internals(call).transports, 'receive', () => recv); t.mock.getter(internals(call).transports, 'rtpCapabilities', () => ({})); let seq = 0;
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => m === 'consume' ? {id: `c-${++seq}`, producerId: (d as {producerId: string}).producerId, kind: 'audio', rtpParameters: {}} : (m === 'resume' && resumePayloads.push(d), {})) as never);
  internals(call).subscribe.call(call, 'p1', 'r1', 'audio'); internals(call).subscribe.call(call, 'p2', 'r2', 'audio'); await internals(call).subscriptions; assert.deepEqual(resumePayloads, [{consumerIds: ['c-1', 'c-2']}]);
  resumePayloads.length = 0; internals(call).subscribe.call(call, 'p3', 'r3', 'audio'); await internals(call).subscriptions; assert.deepEqual(resumePayloads, [{consumerId: 'c-3'}]);
  resumePayloads.length = 0; for (let i = 0; i < 70; i++) internals(call).subscribe.call(call, `bulk-${i}`, `r-${i}`, 'audio');
  await internals(call).subscriptions; assert.deepEqual(resumePayloads.map(p => (p as {consumerIds?: string[]}).consumerIds?.length ?? 1), [64, 6]);
  const cold = new Call(); let joinData: {eagerTransports?: string[]} | undefined; Reflect.set(cold, 'state', 'connected');
  t.mock.method(cold, 'preloadMedia', (async () => { await Promise.resolve(); Reflect.set(cold, 'detectedHandlerName', 'Chrome111'); }) as never);
  t.mock.method(cold as never, 'request' as never, (async (m: string, d: unknown) => m === 'join' ? (joinData = d as {eagerTransports?: string[]}, joinedReply) : {}) as never);
  await cold.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1}); assert.deepEqual(joinData?.eagerTransports, ['send', 'recv']);
  const slow = new Call(); let slowTimeout = 0, slowJoinData: {eagerTransports?: string[]} | undefined, lobbyCalls = 0; Reflect.set(slow, 'state', 'connected');
  t.mock.method(slow, 'preloadMedia', (() => new Promise(() => {})) as never);
  t.mock.method(slow as never, 'request' as never, (async (m: string, d: unknown, ms?: number) => m === 'enterLobby' ? (++lobbyCalls === 1 ? (Reflect.set(slow, 'lobbyWakePending', true), {status: 'waiting', role: 'guest'}) : {status: 'admitted', role: 'guest'}) : m === 'join' ? (slowTimeout = ms ?? 0, slowJoinData = d as {eagerTransports?: string[]}, joinedReply) : {}) as never);
  const t0 = performance.now(); await slow.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1, lobbyProtocol: 1});
  assert.deepEqual([performance.now() - t0 < 1000, lobbyCalls, slowJoinData?.eagerTransports, slowTimeout > 2800], [true, 2, undefined, true]);
  for (const [shouldFail, current] of [[true, true], [false, false]] as const) {
    const closed: string[] = []; let txSeq = 0;
    const lifecycle = new TransportLifecycle({
      createDevice: async () => { if (shouldFail) throw new Error('load_failed'); return {loaded: true, handlerName: 'Chrome111', rtpCapabilities: {}} as never; },
      isCurrent: () => current, obsoleteSetup: () => new Error('obsolete'), recordPhase: () => {},
      request: async (m, d) => m === 'createTransport' ? {id: `tx-${++txSeq}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {}} : (m === 'closeTransport' && closed.push((d as {transportId: string}).transportId), {}),
    });
    await assert.rejects(lifecycle.prepare({rtpCapabilities: {}}, new Set(['publish_audio', 'subscribe']), {iceServers: []}, 1), shouldFail ? /load_failed/ : /obsolete/); assert.deepEqual(closed.sort(), ['tx-1', 'tx-2']);
  }
  await slow.leave(); await cold.leave(); await call.leave();
});
test('selectVideoPublishPlan policy, H1/L2, applySvcSenderDemand, live downgrade H2/H3/H4, M2, and setReceiveCapabilities', async t => {
  assert.throws(() => new Call({videoCodec: 'hevc' as never}), RangeError);
  const cap = (mimeType: string, preferredPayloadType: number, parameters: Record<string, number> = {}) => ({kind: 'video' as const, mimeType, clockRate: 90000, preferredPayloadType, parameters});
  const sendCaps = {codecs: [cap('video/VP8', 96), cap('video/rtx', 97, {apt: 96}), cap('video/VP9', 98, {'profile-id': 2}), cap('video/VP9', 99, {'profile-id': 0}), cap('video/H264', 100, {'packetization-mode': 0}), cap('video/H264', 101, {'packetization-mode': 1}), cap('video/AV1', 102)]};
  const all = ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1'];
  for (const [source, preference, roomVideoCodecs, caps, handlerName, screenSimulcast, expected] of [
    ['camera', 'auto', all, sendCaps, 'Chrome111', false, ['video/VP9', 99, 1, 'L3T3_KEY']], ['camera', 'auto', undefined, undefined, 'Chrome111', false, ['video/VP8', undefined, 3, 'L1T3']],
    ['camera', 'vp8', all, sendCaps, 'Chrome111', false, ['video/VP8', 96, 3, 'L1T3']], ['camera', 'av1', all, sendCaps, 'Chrome111', false, ['video/AV1', 102, 1, 'L3T3_KEY']],
    ['camera', 'auto', all, sendCaps, 'Safari12', false, ['video/H264', 101, 3, undefined]], ['camera', 'auto', all, sendCaps, 'Firefox120', false, ['video/VP8', 96, 3, undefined]],
    ['screen', 'auto', all, sendCaps, 'Chrome111', false, ['video/AV1', 102, 1, 'L1T1']], ['screen', 'auto', ['video/VP8', 'video/VP9'], sendCaps, 'Chrome111', false, ['video/VP9', 99, 1, 'L1T3']], ['screen', 'auto', all, sendCaps, 'Firefox120', false, ['video/VP9', 99, 1, undefined]], ['screen', 'auto', all, sendCaps, 'Chrome111', true, ['video/VP9', 99, 1, 'L2T2_KEY']],
    ['screen', 'auto', all, sendCaps, 'Firefox120', true, ['video/VP8', 96, 2, undefined]], ['camera', 'auto', ['video/H264'], sendCaps, 'Chrome111', false, ['video/H264', 101, 3, 'L1T3']],
  ] as const) { const p = selectVideoPublishPlan({source, preference, roomVideoCodecs, sendCaps: caps, handlerName, screenSimulcast, av1Screen: handlerName === 'Chrome111'}); assert.deepEqual([p.mimeType, p.codec?.preferredPayloadType, p.encodings.length, p.encodings[0]?.scalabilityMode], expected); }
  assert.equal(selectVideoPublishPlan({source: 'screen', preference: 'auto', roomVideoCodecs: all, sendCaps, handlerName: 'Chrome111', av1Screen: true, transformed: true}).mimeType, 'video/VP9');
  assert.equal(selectVideoPublishPlan({source: 'screen', preference: 'auto', roomVideoCodecs: all, sendCaps, handlerName: 'Chrome111'}).mimeType, 'video/VP9', 'a browser that only looks like Chrome shares as VP9');
  const receive = {codecs: [cap('video/VP9', 99), cap('video/rtx', 100, {apt: 99}), cap('video/AV1', 102), cap('video/rtx', 103, {apt: 102})]};
  const offered = (handler?: string) => receivableCapabilities(receive, handler).codecs?.map(c => c.preferredPayloadType);
  assert.equal(receivableCapabilities(receive, 'Firefox120'), receive);
  for (const handler of ['Safari12', 'Chrome111', undefined]) assert.deepEqual(offered(handler), [99, 100], 'only Firefox and real Chromium offer AV1');
  const seenNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgentData: {brands: [{brand: 'Chromium'}]}}});
  try { assert.equal(receivableCapabilities(receive, 'Chrome111'), receive); } finally { Object.defineProperty(globalThis, 'navigator', seenNav); }
  const gallery = selectVideoPublishPlan({source: 'camera', preference: 'vp8', sendCaps, handlerName: 'Chrome111'});
  assert.deepEqual(gallery.encodings.map(e => [e.maxBitrate,e.maxFramerate]), [[80_000,15],[500_000,30],[1_800_000,30]]);
  assert.deepEqual(['camera:L3T3_KEY', 'screen:L2T2_KEY', 'screen:L3T3_KEY'].map(s => { const [source, scalabilityMode] = s.split(':'); return isSpatialSvcProducer({kind: 'video', appData: {source}, rtpParameters: {encodings: [{scalabilityMode}]}} as never); }), [true, false, false]);
  const applied: Array<{scalabilityMode?: string; scaleResolutionDownBy?: number; maxBitrate?: number}> = []; let rejectMode = false;
  const svcProducer = {kind: 'video', rtpParameters: {encodings: [{scalabilityMode: 'L3T3_KEY'}]}, rtpSender: {getParameters: () => ({encodings: [{active: true, scalabilityMode: 'L3T3_KEY'}]}), setParameters: async (p: {encodings: Array<{scalabilityMode?: string; scaleResolutionDownBy?: number; maxBitrate?: number}>}) => { if (rejectMode && p.encodings[0]!.scalabilityMode !== 'L3T3_KEY') throw new Error('mode rejected'); applied.push({...p.encodings[0]!}); }}};
  await applySvcSenderDemand(svcProducer as never, 0); rejectMode = true; await applySvcSenderDemand(svcProducer as never, 1);
  assert.deepEqual(applied, [{active: true, scalabilityMode: 'L1T3', scaleResolutionDownBy: 4, maxBitrate: 120_000}, {active: true, scalabilityMode: 'L3T3_KEY', scaleResolutionDownBy: 2, maxBitrate: 400_000}]);
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!, prevMs = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
  let gumCalls = 0, prodSeq = 0, failProduce = false, holdProduce: (() => void) | undefined;
  const gumConstraints: MediaStreamConstraints[] = [], produced: Array<{codec?: {mimeType?: string}; encodings?: unknown[]; contentHint: string}> = [], closedProducers: string[] = [], degradationPrefs: Array<string | undefined> = [], roomCodecEvents: Array<readonly string[]> = [];
  Object.defineProperty(globalThis, 'MediaStream', {configurable: true, value: class { constructor(private readonly tracks: FakeTrack[]) {} getTracks() { return this.tracks; } }});
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {mediaDevices: {getUserMedia: async (c: MediaStreamConstraints) => (++gumCalls, gumConstraints.push(c), {getTracks: () => [new FakeTrack('video', `cam-${gumCalls}`)]}), getDisplayMedia: async () => ({getTracks: () => [new FakeTrack('video', 'scr-1')]})}}});
  const call = new Call(); call.onRoomCodecs = codecs => { roomCodecEvents.push(codecs); };
  t.after(async () => { Object.defineProperty(globalThis, 'navigator', prevNav); if (prevMs) Object.defineProperty(globalThis, 'MediaStream', prevMs); else Reflect.deleteProperty(globalThis, 'MediaStream'); await call.leave(); });
  Reflect.set(call, 'state', 'joined'); Reflect.set(call, 'detectedHandlerName', 'Chrome111');
  t.mock.method(call as never, 'request' as never, (async (m: string, d: unknown) => {
    if (m === 'produce') { if (holdProduce) await new Promise<void>(r => { const prev = holdProduce; holdProduce = () => { prev?.(); r(); }; }); if (failProduce) throw new Error('produce_failed'); return {id: `cam-${++prodSeq}`}; }
    if (m === 'closeProducer') closedProducers.push((d as {producerId: string}).producerId); return {};
  }) as never);
  await attachSend(call, opts => produced.push({codec: opts.codec, encodings: opts.encodings, contentHint: opts.contentHint}), 'cam', sendCaps, params => degradationPrefs.push(params.degradationPreference));
  const wait = async (cond: () => boolean) => { for (let i = 0; i < 40 && !cond(); i++) await new Promise(r => setTimeout(r, 10)); };
  internals(call).applyRoomCodecs(['video/AV1'], internals(call).generation, false); const track = await call.publish('camera');
  assert.deepEqual([gumCalls, produced[0]?.codec?.mimeType, produced[0]?.contentHint, degradationPrefs.length], [1, 'video/AV1', 'motion', 0]);
  holdProduce = () => {}; internals(call).applyRoomCodecs(['video/VP9', 'video/VP8'], internals(call).generation, true);
  await wait(() => produced.length === 2); internals(call).applyRoomCodecs(['video/VP8'], internals(call).generation, true);
  holdProduce(); holdProduce = undefined; await wait(() => produced.length === 3 && internals(call).codecSwitches.size === 0);
  const downgraded = internals(call).publications.get('camera');
  assert.deepEqual([gumCalls, closedProducers, produced.map(p => p.codec?.mimeType), (produced[2]?.encodings as unknown[])?.length, Object.is(downgraded?.track, track), roomCodecEvents.at(-1)], [1, ['cam-1', 'cam-2'], ['video/AV1', 'video/VP9', 'video/VP8'], 3, true, ['video/VP8']]);
  failProduce = true; internals(call).applyRoomCodecs(['video/H264'], internals(call).generation, true);
  await wait(() => internals(call).codecSwitches.size === 0 && !internals(call).publications.has('camera'));
  assert.deepEqual([downgraded!.track.stops, internals(call).retained.size, internals(call).publications.size], [1, 0, 0]);
  failProduce = false; const stale = new FakeTrack('video', 'cam-stale'); internals(call).retained.set('camera', stale);
  const explicitTrack = await call.publish('camera', 'cam-explicit');
  assert.deepEqual([stale.stops, Object.is(explicitTrack, stale), (gumConstraints.at(-1)?.video as MediaTrackConstraints)?.deviceId], [1, false, {exact: 'cam-explicit'}]);
  await call.unpublish('camera'); internals(call).applyRoomCodecs(['video/VP9', 'video/VP8'], internals(call).generation, false);
  await call.publish('screen', {simulcast: true}); assert.equal(degradationPrefs.at(-1), 'maintain-resolution'); const screenStart = produced.length;
  internals(call).applyRoomCodecs(['video/VP8'], internals(call).generation, true);
  await wait(() => produced.length > screenStart && internals(call).codecSwitches.size === 0);
  const screenPub = internals(call).publications.get('screen');
  assert.deepEqual([screenPub?.rtpParameters.codecs?.[0]?.mimeType, screenPub?.rtpParameters.encodings?.length], ['video/VP8', 2]);
  internals(call).recovering = true; internals(call).dispose(); assert.equal(internals(call).screenSimulcastActive, true);
  internals(call).recovering = false; internals(call).dispose(); assert.equal(internals(call).screenSimulcastActive, false);
  const sync = new Call(); const rpcs: Array<[string, Record<string, unknown>]> = [];
  Reflect.set(sync, 'state', 'connected'); t.mock.method(sync, 'preloadMedia', (async () => {}) as never);
  internals(sync).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => ({}), createRecvTransport: () => Object.assign(new EventEmitter(), {id: 'recv', direction: 'recv', closed: false, observer: new EventEmitter(), close() {}}), rtpCapabilities: {codecs: [{mimeType: 'video/VP9'}]}} as never);
  t.mock.method(sync as never, 'request' as never, (async (m: string, d: Record<string, unknown>) => (rpcs.push([m, d]), m === 'join' ? {connection: 'me', expires_in: 300, rtpCapabilities: {codecs: [{mimeType: 'video/VP9'}]}, actions: ['subscribe'], session: 's', incarnation: 1} : m === 'createTransport' ? {id: 'recv', iceParameters: {}, iceCandidates: [], dtlsParameters: {}} : {})) as never);
  await sync.join({token: 't', project: 'p', room: 'r', session: 's', incarnation: 1});
  assert.deepEqual([rpcs.find(([m]) => m === 'join')?.[1]?.codecNegotiation, 'recvRtpCapabilities' in (rpcs.find(([m]) => m === 'join')?.[1] ?? {}), rpcs.some(([m]) => m === 'setReceiveCapabilities')], [1, false, true]);
  await sync.leave();
});

test('microphone packet duration respects gateway and client ceilings', async t => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {configurable:true, value:{mediaDevices:{getUserMedia:async()=>({getTracks:()=>[new FakeTrack('audio')]})}}});
  t.after(()=>{Object.defineProperty(globalThis,'navigator',nav);});
  for(const [gateway, audioPtime, expected] of [[60,undefined,60],[60,20,20],[60,40,40],[40,60,40]] as const){
    const call=new Call({audioPtime});
    Reflect.set(call,'state','connected');
    t.mock.method(call as never,'request' as never,(async(method:string)=>method==='join'?{
      session:'s',incarnation:1,connection:'present',actions:[],rtpCapabilities:{codecs:[{mimeType:'audio/opus',parameters:{ptime:gateway}}]},
    }:{id:'mic'}) as never);
    await call.join({project:'alpha',room:'voice',token:'fixture',session:'s',incarnation:1});
    let duration:number|undefined;
    await attachSend(call,opts=>{duration=opts.codecOptions?.opusPtime;});
    await call.publish('mic');
    assert.equal(duration,expected);
    await call.leave();
  }
});

test('wave 4 fail-closed RTP hooks, processorFailureMode fail, and signaling URL downgrade guard', async t => {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => ({getTracks: () => [new FakeTrack('audio')]}),
      },
    },
  });
  t.after(() => { Object.defineProperty(globalThis, 'navigator', prevNav); });

  const senderRpcs: string[] = [];
  let trackEnabledDuringProduce = true;
  const senderCall = new Call({onRtpSender: () => {}});
  t.after(async () => senderCall.leave());
  Reflect.set(senderCall, 'state', 'joined');
  t.mock.method(senderCall as never, 'request' as never, (async (m: string) => (senderRpcs.push(m), {id: 'p-1'})) as never);
  await attachSend(senderCall, opts => { trackEnabledDuringProduce = opts.trackEnabledAtCall; });
  await assert.rejects(() => senderCall.publish('mic'), {code: 'rtp_hook_not_invoked'});
  assert.equal(trackEnabledDuringProduce, false);
  assert.equal(internals(senderCall).publications.size, 0);
  assert.ok(senderRpcs.includes('closeProducer'));

  const recvErrors: Error[] = [];
  let onTrackCalls = 0;
  let consumerClosed = false;
  const recvCall = new Call({onRtpReceiver: () => {}});
  t.after(async () => recvCall.leave());
  recvCall.onError = err => recvErrors.push(err);
  recvCall.onTrack = () => { onTrackCalls++; };
  Reflect.set(recvCall, 'state', 'joined');
  Reflect.set(recvCall, 'actions', new Set(['subscribe']));
  t.mock.method(recvCall as never, 'request' as never, (async (m: string) => (
    m === 'consume' ? {id: 'c-1', producerId: 'p-1', kind: 'audio', rtpParameters: {}} : {}
  )) as never);
  const fakeRecv = {
    id: 'recv-1',
    consume: async () => ({
      id: 'c-1',
      kind: 'audio',
      track: new FakeTrack('audio'),
      observer: new EventEmitter(),
      close() { consumerClosed = true; },
    }),
  };
  Reflect.set(internals(recvCall).transports, 'receive', () => fakeRecv);
  internals(recvCall).subscribe('p-1', 'conn-1', 'audio');
  await internals(recvCall).subscriptions;
  assert.equal(onTrackCalls, 0);
  assert.equal(consumerClosed, true);
  assert.equal((recvErrors[0] as {code?: string})?.code, 'rtp_hook_not_invoked');

  const procCall = new Call({processorFailureMode: 'fail'});
  t.after(async () => procCall.leave());
  Reflect.set(procCall, 'state', 'joined');
  let triggerInFlightError: ((cause: unknown) => void) | undefined;
  let disposedCount = 0;
  t.mock.method(procCall as never, 'request' as never, (async (m: string) => {
    if (m === 'produce' && triggerInFlightError) {
      const fire = triggerInFlightError;
      triggerInFlightError = undefined;
      fire(new Error('mid-flight crash'));
    }
    return {id: 'p-proc'};
  }) as never);
  await attachSend(procCall);
  const asTrack = (track: FakeTrack): MediaStreamTrack => track as never;
  await procCall.setProcessor('mic', (_raw, ctx) => {
    triggerInFlightError = ctx.onError;
    return {track: asTrack(new FakeTrack('audio')), dispose: () => { disposedCount++; }};
  });
  await assert.rejects(() => procCall.publish('mic'), {code: 'processor_failed'});
  assert.equal(internals(procCall).publications.size, 0);
  assert.ok(disposedCount >= 1);

  disposedCount = 0;
  await procCall.setProcessor('mic', () => ({
    track: asTrack(new FakeTrack('audio')),
    dispose: () => { disposedCount++; },
  }));
  await procCall.publish('mic');
  const activeProd = internals(procCall).publications.get('mic')!;
  await assert.rejects(() => procCall.setProcessor('mic', () => { throw new Error('swap failed'); }), {code: 'processor_failed'});
  assert.equal(internals(procCall).publications.size, 0);
  assert.equal(activeProd.closed, true);
  assert.equal(disposedCount, 1);

  const downgradeCall = new Call({allowInsecureWs: true});
  t.after(async () => downgradeCall.leave());
  Reflect.set(downgradeCall, 'signalingUrl', 'wss://media.example.com/signal');
  Reflect.set(downgradeCall, 'recovering', true);
  await assert.rejects(() => downgradeCall.connect('ws://media.example.com/signal'), {code: 'scope_mismatch'});
  await assert.rejects(() => downgradeCall.connect('wss://media.example.com/signal?tok=1'), {code: 'invalid_url'});

  const rawCall = new Call();
  t.after(async () => rawCall.leave());
  Reflect.set(rawCall, 'state', 'joined');
  let triggerRawError: ((cause: unknown) => void) | undefined;
  t.mock.method(rawCall as never, 'request' as never, (async (m: string) => {
    if (m === 'produce' && triggerRawError) {
      const fire = triggerRawError;
      triggerRawError = undefined;
      fire(new Error('raw-mode crash'));
    }
    return {id: 'p-raw'};
  }) as never);
  await attachSend(rawCall);
  await rawCall.setProcessor('mic', (_raw, ctx) => {
    triggerRawError = ctx.onError;
    return {track: asTrack(new FakeTrack('audio'))};
  });
  await rawCall.publish('mic');
  assert.equal(internals(rawCall).publications.has('mic'), true);

  const previewRetryCall = new Call({onRtpSender: () => {}});
  t.after(async () => previewRetryCall.leave());
  const prevMediaStream = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
  Object.defineProperty(globalThis, 'MediaStream', {
    configurable: true,
    value: class {
      constructor(private readonly tracks: FakeTrack[]) {}
      getTracks() { return this.tracks; }
    },
  });
  t.after(() => {
    if (prevMediaStream) Object.defineProperty(globalThis, 'MediaStream', prevMediaStream);
    else Reflect.deleteProperty(globalThis, 'MediaStream');
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => ({getTracks: () => [new FakeTrack('audio')]}),
      },
    },
  });
  const previewTrack = await previewRetryCall.preview('mic');
  Reflect.set(previewRetryCall, 'state', 'joined');
  let produceAttempts = 0;
  t.mock.method(previewRetryCall as never, 'request' as never, (async () => ({id: 'p-prev'})) as never);
  const fakeSend = Object.assign(new EventEmitter(), {
    id: 'send-prev', direction: 'send', closed: false, observer: new EventEmitter(), close() { this.closed = true; },
    produce: async (opts: {track: FakeTrack; onRtpSender?: (s: RTCRtpSender) => void}) => {
      produceAttempts++;
      if (produceAttempts === 1) throw new Error('transient');
      opts.onRtpSender?.({} as never);
      return {id: 'p-prev', kind: 'audio', track: opts.track, paused: false, closed: false, rtpParameters: {}, pause() {}, resume() {}, close() {}, async replaceTrack() {}, on() {}};
    },
  });
  internals(previewRetryCall).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => fakeSend});
  await internals(previewRetryCall).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio']), {iceServers: []}, internals(previewRetryCall).generation);
  await assert.rejects(() => previewRetryCall.publish('mic'), /transient/);
  assert.equal(previewTrack.enabled, true);
  await previewRetryCall.publish('mic');
  assert.equal(previewTrack.enabled, true);

  const muteRaceCall = new Call({onRtpSender: () => {}});
  t.after(async () => muteRaceCall.leave());
  Reflect.set(muteRaceCall, 'state', 'joined');
  t.mock.method(muteRaceCall as never, 'request' as never, (async () => ({id: 'p-mute'})) as never);
  const muteSend = Object.assign(new EventEmitter(), {
    id: 'send-mute', direction: 'send', closed: false, observer: new EventEmitter(), close() { this.closed = true; },
    produce: async (opts: {track: FakeTrack; onRtpSender?: (s: RTCRtpSender) => void}) => {
      await muteRaceCall.setMuted('mic', true);
      opts.onRtpSender?.({} as never);
      assert.equal(opts.track.enabled, false);
      return {id: 'p-mute', kind: 'audio', track: opts.track, paused: false, closed: false, rtpParameters: {}, pause() {}, resume() {}, close() {}, async replaceTrack() {}, on() {}};
    },
  });
  internals(muteRaceCall).createMediaDevice = async () => ({load: async () => {}, createSendTransport: () => muteSend});
  await internals(muteRaceCall).transports.prepare({rtpCapabilities: {}}, new Set(['publish_audio']), {iceServers: []}, internals(muteRaceCall).generation);
  await muteRaceCall.publish('mic');
  assert.equal(internals(muteRaceCall).publications.get('mic')!.track.enabled, false);
});

type DemandInternals = {
 publications:Map<string,{id:string}>;
 senderDemand:Map<string,{revision:number;layer:number}>;
 applySenderDemand(id:string):Promise<void>;
 republishRetained(source:string,producer:{id:string}):Promise<void>;
};
function fakeCamera(id: string, layers: number) {
 const parameters={encodings:Array.from({length:layers},()=>({active:true}))};
 const state={writes:0,failures:0,negotiated:0};
 const track=new FakeTrack('video',`track-${id}`);
 const sender={getParameters:()=>structuredClone(parameters),setParameters:async(next:typeof parameters)=>{if(state.failures>0){state.failures--;throw new Error('InvalidStateError');}state.writes++;parameters.encodings=next.encodings;}};
 const producer={id,kind:'video',paused:false,closed:false,track,appData:{source:'camera'},rtpSender:sender,rtpParameters:{encodings:Array.from({length:layers},()=>({}))},close(){producer.closed=true;},
  // SAFETY: a new producer has no layer limit until one is set.
  maxSpatialLayer:undefined as number|undefined,
  async setMaxSpatialLayer(layer:number){const next=sender.getParameters();next.encodings.forEach((encoding,index)=>{encoding.active=index<=layer;});await sender.setParameters(next);producer.maxSpatialLayer=layer;state.negotiated++;}};
 return {producer,state,active:()=>parameters.encodings.map(encoding=>encoding.active)};
}

test('sender demand picks layers for simulcast and turns a single encoding on or off',async()=>{
 const simulcast=fakeCamera('three',3),pair=fakeCamera('two',2),single=fakeCamera('one',1);
 for(const [camera,layer,expected] of [
  [simulcast,-1,[false,false,false]],[simulcast,0,[true,false,false]],[simulcast,2,[true,true,true]],
  [pair,-1,[false,false]],[pair,0,[true,false]],[pair,2,[true,true]],[single,-1,[false]],[single,0,[true]],
 ] as const){await applyVideoSenderDemand(camera.producer as never,layer);assert.deepEqual(camera.active(),expected);}
 const writes=simulcast.state.writes;
 await applyVideoSenderDemand(simulcast.producer as never,2);
 assert.equal(simulcast.state.writes,writes,'an unchanged state writes nothing');
 assert.deepEqual([simulcast.state.negotiated,pair.state.negotiated,single.state.negotiated],[3,3,0],'simulcast layers go through the negotiated limit');
 await simulcast.producer.rtpSender.setParameters({encodings:[{active:false},{active:false},{active:false}]});
 await applyVideoSenderDemand(simulcast.producer as never,2);
 assert.deepEqual(simulcast.active(),[true,true,true],'layers that drifted from the limit are set again');
 single.state.failures=1;
 await assert.rejects(applyVideoSenderDemand(single.producer as never,-1));
});

test('a camera the browser refuses to pause or restart is retried and never replaced',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const call=new Call(),{producer,state,active}=fakeCamera('camera',3),replaced:string[]=[];
 const flush=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
 const demanding:DemandInternals=call as never;
 demanding.publications.set('camera',producer);
 demanding.republishRetained=async(_source,old)=>{replaced.push(old.id);};
 const apply=async(layer:number)=>{demanding.senderDemand.set('camera',{revision:1,layer});void demanding.applySenderDemand('camera');await flush();};
 state.failures=1;
 await apply(-1);
 assert.deepEqual(active(),[true,true,true]);
 t.mock.timers.tick(250);await flush();
 assert.deepEqual(active(),[false,false,false],'a failed pause is tried again');
 state.failures=2;
 await apply(0);
 t.mock.timers.tick(250);await flush();
 assert.deepEqual(active(),[false,false,false]);
 t.mock.timers.tick(1000);await flush();
 assert.deepEqual(active(),[true,false,false],'a failed restart is tried again');
 state.failures=Infinity;
 await apply(2);
 for(const wait of [250,1000,4000,10000,10000]){t.mock.timers.tick(wait);await flush();}
 assert.deepEqual(active(),[true,false,false],'a refused change leaves the working layers alone');
 assert.deepEqual(replaced,[],'replacing a silent camera is left to health repair');
 state.failures=0;
 t.mock.timers.tick(10000);await flush();
 assert.deepEqual(active(),[true,true,true]);
 state.failures=1;
 demanding.senderDemand.set('camera',{revision:2,layer:0});
 void demanding.applySenderDemand('camera');
 demanding.senderDemand.set('camera',{revision:3,layer:-1});
 void demanding.applySenderDemand('camera');
 await flush();
 assert.deepEqual(active(),[false,false,false]);
 const writes=state.writes;
 demanding.senderDemand.set('camera',{revision:4,layer:2});
 t.mock.timers.tick(20000);await flush();
 assert.equal(state.writes,writes,'a newer change cancels the older retry');
});
