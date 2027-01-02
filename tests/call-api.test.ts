import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {Call, CallError, ME, type CallEvents, type CallOptions, type JoinGrant, type JoinOptions} from '@frappe/finch';
import {FakeTrack, fakeDevices, fakeGateway, fakeMediaDevice} from './fixtures/fake-gateway.js';

const timeout = 10_000;
const me = {connection: 'me', subject: 'alice', name: 'Alice', role: 'host'};
const bob = {connection: 'c-bob', subject: 'bob', role: 'member'};
const message = (id: string, subject: string, connection = subject === 'alice' ? 'me' : 'c-' + subject) => ({id, connection, subject, text: id, time: 1});

type Internals = {engine: {createMediaDevice: () => Promise<unknown>; onTrack: (track: FakeTrack, id: string, connection: string) => void}};

const internals = (call: Call): Internals => call as never;

async function setup(t: TestContext, {call: options, reply, join}: {call?: CallOptions; reply?: (method: string, data: any) => unknown; join?: Record<string, unknown>} = {}) {
  const media = fakeDevices(t);
  const people = [me, bob];
  const gateway = await fakeGateway(t, (method, data) => reply?.(method, data) ?? (method === 'join'
    ? {
      actions: ['publish_audio', 'publish_video', 'publish_screen', 'use_captions'], connection: 'me', session: 's', incarnation: 1,
      rtpCapabilities: {codecs: []}, iceServers: [], roster: {items: [...people], cursor: 1}, memberCount: people.length, ...join,
    }
    : method === 'lobbySnapshot' ? {role: 'host', waiting: []} : undefined));
  const call = new Call({reconnectTimeoutMs: 4000, ...options});
  const {engine} = internals(call);
  engine.createMediaDevice = async () => fakeMediaDevice();
  const grant = {token: 'token', protocol: 1, project: 'p', room: 'r', session: 's', incarnation: 1, signaling_url: gateway.url} as JoinGrant;
  const reasons: string[] = [];
  const events: [string, unknown][] = [];
  const record = (...names: (keyof CallEvents)[]) => { for (const name of names) call.on(name, payload => events.push([name, payload])); };
  const until = (check: () => boolean) => new Promise<void>(resolve => {
    if (check()) return resolve();
    const stop = call.subscribe(() => { if (check()) { stop(); resolve(); } });
  });
  t.after(() => call.leave());
  return {
    call, media, gateway, grant, reasons, events, record, until, people, engine,
    join: (extra: Partial<JoinOptions> = {}) => call.join({getGrant: async ({reason}) => { reasons.push(reason); return grant; }, ...extra}),
    async reconnect() {
      gateway.drop();
      await until(() => call.snapshot.status === 'reconnecting');
      await until(() => call.snapshot.status === 'joined' && !call.snapshot.mic.pending && !call.snapshot.camera.pending);
    },
  };
}

test('a call goes from idle to joined to ended, with people and permissions', {timeout}, async t => {
  const {call, join, events, record, until} = await setup(t);
  record('statusChanged', 'ended');
  assert.equal(call.snapshot.status, 'idle');
  assert.equal(call.snapshot.can.mic, false);
  await join();
  const {snapshot} = call;
  assert.equal(snapshot.status, 'joined');
  assert.deepEqual(snapshot.participants.map(({id, userId, name, isLocal}) => [id, userId, name, isLocal]), [['me', 'alice', 'Alice', true], ['c-bob', 'bob', 'bob', false]]);
  assert.equal(snapshot.localParticipant, snapshot.participants[0]);
  assert.deepEqual([snapshot.role, snapshot.can.mic, snapshot.can.moderate, snapshot.can.setRoles, snapshot.can.recordVideo], ['host', true, true, true, false]);
  assert.equal(call.snapshot, call.snapshot);
  await call.leave();
  assert.deepEqual([call.snapshot.status, call.snapshot.endReason, call.snapshot.participants.length], ['ended', 'left', 0]);
  await until(() => events.length === 4);
  assert.deepEqual(events.map(([name, payload]) => name === 'ended' ? (payload as {reason: string}).reason : (payload as {status: string}).status), ['joining', 'joined', 'left', 'ended']);
  await join();
  assert.equal(call.snapshot.status, 'joined');
  assert.equal(call.snapshot.endReason, undefined);
});

test('devices opened before joining are sent without opening them again', {timeout}, async t => {
  const {call, join, media, gateway} = await setup(t);
  await call.camera.enable();
  assert.equal(call.snapshot.camera.enabled, true);
  assert.equal(call.snapshot.camera.deviceId, 'video-device');
  const {track} = call.snapshot.camera;
  await join({mic: true});
  await call.mic.enable();
  assert.deepEqual(media.captured.map(row => row.kind), ['video', 'audio']);
  assert.equal(call.snapshot.localParticipant?.camera.track, track);
  assert.equal(call.snapshot.localParticipant?.mic.muted, false);
  assert.equal(gateway.count('join'), 1);
  await call.leave();
  assert.deepEqual(media.live(), []);
  assert.equal(call.snapshot.camera.enabled, false);
});

test('mute keeps the mic open, and unmute turns it on when it is off', {timeout}, async t => {
  const {call, join, media, gateway} = await setup(t);
  await join();
  assert.equal(call.snapshot.mic.muted, true);
  await call.mic.toggleMute();
  assert.deepEqual([call.snapshot.mic.enabled, call.snapshot.mic.muted], [true, false]);
  await call.mic.toggleMute();
  assert.deepEqual([call.snapshot.mic.enabled, call.snapshot.mic.muted, media.live().length], [true, true, 1]);
  assert.equal(gateway.count('pauseProducer'), 1);
  await call.mic.disable();
  assert.deepEqual([call.snapshot.mic.enabled, call.snapshot.mic.muted, media.live().length], [false, true, 0]);
});

test('a denied camera does not fail the join', {timeout}, async t => {
  const {call, join, media, until} = await setup(t);
  media.denied.add('video');
  await join({camera: true});
  await until(() => call.snapshot.camera.error !== undefined);
  assert.deepEqual([call.snapshot.status, call.snapshot.camera.enabled, call.snapshot.camera.error?.code], ['joined', false, 'permission_denied']);
  media.denied.clear();
  await call.camera.toggle();
  assert.deepEqual([call.snapshot.camera.enabled, call.snapshot.camera.error], [true, undefined]);
});

test('turning a device off while it is opening leaves it off', {timeout}, async t => {
  const {call, join, media, until} = await setup(t);
  await join();
  const gate = Promise.withResolvers<void>();
  media.gate.wait = gate.promise;
  const enabling = call.camera.enable();
  await until(() => call.snapshot.camera.pending);
  await call.camera.disable();
  gate.resolve();
  await assert.rejects(enabling, {code: 'cancelled'});
  assert.deepEqual([call.snapshot.camera.enabled, call.snapshot.error, media.live().length], [false, undefined, 0]);
});

test('a reconnect keeps people listed and returns only the devices that were on', {timeout}, async t => {
  const {call, join, gateway, reasons, events, record, until, people} = await setup(t);
  await join();
  await call.mic.enable();
  await call.mic.mute();
  await call.screen.start();
  record('participantJoined', 'participantLeft');
  people.push({connection: 'c-carol', subject: 'carol', role: 'member'});
  gateway.drop();
  await until(() => call.snapshot.status === 'reconnecting');
  assert.deepEqual([call.snapshot.participants.length, call.snapshot.mic.enabled, call.snapshot.mic.pending], [2, true, true]);
  await until(() => call.snapshot.status === 'joined' && !call.snapshot.mic.pending);
  assert.deepEqual([call.snapshot.mic.enabled, call.snapshot.mic.muted, call.snapshot.camera.enabled, call.snapshot.screen.enabled], [true, true, false, false]);
  assert.deepEqual(reasons, ['join', 'reconnect']);
  assert.equal(call.snapshot.participants.length, 3);
  assert.deepEqual(events, []);
  await until(() => !call.snapshot.connection.isRestoringMedia);
});

test('devices stay off after a reconnect with resumeDevices false', {timeout}, async t => {
  const {call, join, media, reconnect} = await setup(t);
  await join({resumeDevices: false});
  await call.camera.enable();
  await reconnect();
  assert.deepEqual([call.snapshot.camera.enabled, media.live().length, media.captured.length], [false, 0, 1]);
});

test('a camera that cannot return after a reconnect does not end the call', {timeout}, async t => {
  const {call, join, media, reconnect} = await setup(t);
  await join();
  await call.camera.enable();
  media.denied.add('video');
  await reconnect();
  assert.deepEqual([call.snapshot.status, call.snapshot.camera.enabled, call.snapshot.camera.error?.code], ['joined', false, 'permission_denied']);
});

test('a removed participant sees why the call ended, and the next call starts with devices off', {timeout}, async t => {
  const {call, join, gateway, media, until, events, record} = await setup(t);
  await join();
  await call.camera.enable();
  record('ended', 'error');
  gateway.send('authorityClosed', {reason: 'remove_participant'});
  await until(() => call.snapshot.status === 'ended');
  assert.deepEqual([call.snapshot.endReason, call.snapshot.error?.detail, media.live().length], ['removed', 'removed', 0]);
  assert.deepEqual(events.map(([name]) => name), ['ended']);
  await join();
  assert.deepEqual([call.snapshot.error, call.snapshot.camera.enabled, media.captured.length], [undefined, false, 1]);
});

test('a call ends as connection_lost when reconnecting takes too long', {timeout}, async t => {
  let attempts = 0;
  const {call, gateway, grant, until} = await setup(t, {call: {reconnectTimeoutMs: 400}});
  await call.join({getGrant: async () => { if (attempts++) throw new Error('offline'); return grant; }});
  gateway.drop();
  await until(() => call.snapshot.status === 'ended');
  assert.equal(call.snapshot.endReason, 'connection_lost');
});

test('access_denied while reconnecting ends the call at once', {timeout}, async t => {
  const {call, gateway, grant, until, reasons} = await setup(t);
  await call.join({getGrant: async ({reason}) => {
    reasons.push(reason);
    if (reason === 'reconnect') throw new CallError('access_denied', 'Signed out');
    return grant;
  }});
  gateway.drop();
  await until(() => call.snapshot.status === 'ended');
  assert.deepEqual([call.snapshot.endReason, call.snapshot.error?.code, reasons.length], ['access_expired', 'access_denied', 2]);
});

test('leaving while the grant is pending cancels the join, and joining again works', {timeout}, async t => {
  const {call, join, grant, gateway} = await setup(t);
  const pending = Promise.withResolvers<JoinGrant>();
  let signal: AbortSignal | undefined;
  const first = call.join({getGrant: request => { signal = request.signal; return pending.promise; }});
  await call.leave();
  await assert.rejects(first, {code: 'cancelled'});
  assert.equal(signal?.aborted, true);
  await join();
  pending.resolve(grant);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([call.snapshot.status, gateway.count('join')], ['joined', 1]);
});

test('joining again right after leave waits for the old call to close', {timeout}, async t => {
  const {call, join, gateway} = await setup(t);
  await join();
  void call.leave();
  assert.equal(call.snapshot.status, 'ended');
  await join();
  assert.deepEqual([call.snapshot.status, call.snapshot.participants.length, gateway.count('join')], ['joined', 2, 2]);
});

test('a failed join returns to idle with an error and keeps the camera preview', {timeout}, async t => {
  const {call, join, gateway, media} = await setup(t);
  await call.camera.enable();
  await assert.rejects(call.join({getGrant: async () => { throw new Error('backend down'); }}), {name: 'CallError', code: 'unknown', message: 'backend down'});
  assert.deepEqual([call.snapshot.status, call.snapshot.error?.message, media.live().length], ['idle', 'backend down', 1]);
  await assert.rejects(call.join({getGrant: async () => ({token: 't', protocol: 1})}), {code: 'invalid_request'});
  await join();
  assert.deepEqual([call.snapshot.status, call.snapshot.error, gateway.count('join')], ['joined', undefined, 1]);
});

test('an ignored failure reaches the snapshot and the error event only once', {timeout}, async t => {
  const {call, join, events, record, until} = await setup(t, {reply: method =>
    method === 'sendChat' ? Object.assign(new Error('Slow down'), {code: 'rate_limited'}) : undefined});
  await join();
  record('error');
  void call.chat.send('hi');
  await until(() => call.snapshot.error !== undefined);
  assert.deepEqual([call.snapshot.error?.code, call.snapshot.error?.detail, call.snapshot.error?.retryable], ['capacity_reached', 'rate_limited', true]);
  assert.equal(events.length, 1);
  call.clearError();
  assert.equal(call.snapshot.error, undefined);
});

test('an action cut short by leaving is cancelled and leaves no error', {timeout}, async t => {
  const {call, join, gateway, events, record} = await setup(t);
  await join();
  record('error');
  gateway.held.add('sendChat');
  const sending = call.chat.send('hi');
  await call.leave();
  await assert.rejects(sending, {code: 'cancelled'});
  assert.deepEqual([call.snapshot.status, call.snapshot.endReason, call.snapshot.error, events.length], ['ended', 'left', undefined, 0]);
});

test('a background request cut short by leaving leaves no error', {timeout}, async t => {
  const {call, join, gateway, events, record} = await setup(t);
  await join();
  record('error');
  for (const method of ['roomDataReplay', 'roomDataSnapshot']) gateway.held.add(method);
  gateway.send('roomDataChanged', {});
  while (!gateway.requests.some(({method}) => method.startsWith('roomData'))) await new Promise(resolve => setImmediate(resolve));
  await call.leave();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([call.snapshot.status, call.snapshot.endReason, call.snapshot.error, events.length], ['ended', 'left', undefined, 0]);
});

test('chat counts only new messages from others, across a reconnect', {timeout}, async t => {
  const history = [message('old', 'bob')];
  const {call, join, gateway, events, record, until, reconnect} = await setup(t, {join: {daily: {messages: history, hands: [], polls: [], pinned: null}}});
  await join();
  record('chatMessage');
  assert.deepEqual([call.snapshot.chat.messages.length, call.snapshot.chat.unreadCount], [1, 0]);
  const send = (row: ReturnType<typeof message>) => { history.push(row); gateway.send('chat', row); };
  send(message('mine', 'alice'));
  send(message('new', 'bob'));
  await until(() => call.snapshot.chat.unreadCount === 1);
  history.push(message('missed', 'bob'));
  await reconnect();
  await until(() => call.snapshot.chat.unreadCount === 2);
  assert.deepEqual(events.map(([, payload]) => (payload as CallEvents['chatMessage']).message.id), ['mine', 'new', 'missed']);
  assert.equal(call.snapshot.chat.messages[0]?.name, 'bob');
  call.chat.markRead();
  assert.equal(call.snapshot.chat.unreadCount, 0);
});

test('people who come and go are announced, and others keep their object', {timeout}, async t => {
  const {call, join, gateway, events, record, until} = await setup(t);
  await join();
  record('participantJoined', 'participantLeft');
  const before = call.snapshot.participants[1];
  gateway.send('rosterDelta', {cursor: 2, participant: {connection: 'c-carol', subject: 'carol', name: 'Carol', role: 'guest'}});
  await until(() => call.snapshot.participants.length === 3);
  assert.equal(call.snapshot.participants[1], before);
  assert.equal(call.snapshot.participantCount, 3);
  gateway.send('rosterDelta', {cursor: 3, removed: 'c-carol'});
  await until(() => call.snapshot.participants.length === 2);
  gateway.send('rosterDelta', {cursor: 4, removed: 'c-bob'});
  await until(() => call.snapshot.participants.length === 1);
  assert.equal(call.snapshot.participantCount, 1);
  assert.deepEqual(events.map(([name, payload]) => [name, (payload as CallEvents['participantLeft']).participant.name]), [['participantJoined', 'Carol'], ['participantLeft', 'Carol'], ['participantLeft', 'bob']]);
});

test('participants show remote media, speaking and raised hands', {timeout}, async t => {
  const {call, join, gateway, until} = await setup(t, {join: {producers: [
    {id: 'p-mic', kind: 'audio', source: 'mic', connection: 'c-bob', paused: true}, {id: 'p-cam', kind: 'video', source: 'camera', connection: 'c-bob'},
  ]}});
  await join();
  const row = () => call.snapshot.participants.find(participant => participant.id === 'c-bob');
  assert.deepEqual([row()?.mic.muted, row()?.camera.enabled, row()?.camera.track], [true, true, undefined]);
  gateway.send('producerResumed', {id: 'p-mic'});
  gateway.send('hands', [{subject: 'bob', endpoint: 'e', connection: 'c-bob', time: 5, order: 1}]);
  gateway.send('activeSpeakers', {speakers: [{connection: 'c-bob', producerId: 'p-mic'}]});
  await until(() => row()?.isSpeaking === true);
  assert.deepEqual([row()?.mic.muted, row()?.handRaised, call.snapshot.activeSpeakerIds], [false, true, ['c-bob']]);
  assert.deepEqual(call.advanced.publications().map(({id, participantId}) => [id, participantId]), [['p-mic', 'c-bob'], ['p-cam', 'c-bob']]);
});

test('a host sees the lobby without asking for it', {timeout}, async t => {
  let waiting = [{id: 'e1', revision: '1', connection: 'x', subject: 'dave', name: '', role: 'guest'}];
  const {call, join, gateway, until} = await setup(t, {reply: method => {
    if (method === 'lobbySnapshot') return {role: 'host', waiting};
    if (method === 'decideLobby') { waiting = []; return {}; }
    return undefined;
  }});
  await join();
  await until(() => call.snapshot.lobby.length === 1);
  const [entry] = call.snapshot.lobby;
  assert.deepEqual([entry?.userId, entry?.name], ['dave', 'dave']);
  await call.lobby.admit(entry!);
  assert.deepEqual(call.snapshot.lobby, []);
  assert.deepEqual(gateway.requests.find(row => row.method === 'decideLobby')?.data.entries, [{id: 'e1', revision: '1'}]);
});

test('a busy lobby is loaded at a steady pace, and a rate limit is retried without an error', {timeout}, async t => {
  let limited = true;
  const waiting: object[] = [];
  const {call, join, gateway, until} = await setup(t, {reply: method => {
    if (method !== 'lobbySnapshot') return undefined;
    if (!limited) return {role: 'host', waiting: [...waiting]};
    limited = false;
    return Object.assign(new Error('Too many requests'), {code: 'rate_limited'});
  }});
  await join();
  for (let index = 0; index < 30; index++) {
    waiting.push({id: 'e' + index, revision: '1', connection: 'x', subject: 'guest' + index, name: '', role: 'guest'});
    gateway.send('lobbyChanged', {});
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await until(() => call.snapshot.lobby.length === 30);
  assert.ok(gateway.count('lobbySnapshot') <= 3);
  assert.equal(call.snapshot.error, undefined);
});

test('a waiting guest is shown as waiting, and a denied one as ended', {timeout}, async t => {
  let denied = false;
  const {call, gateway, grant, until} = await setup(t, {reply: method => method !== 'enterLobby' ? undefined
    : denied ? Object.assign(new Error('Denied'), {code: 'lobby_denied'}) : {status: 'waiting', role: 'guest'}});
  const joining = call.join({getGrant: async () => ({...grant, lobbyProtocol: 1}), camera: true});
  await until(() => call.snapshot.status === 'waiting');
  await call.camera.enable();
  assert.deepEqual([call.snapshot.camera.enabled, gateway.count('join')], [true, 0]);
  denied = true;
  gateway.send('lobbyWake', {});
  await assert.rejects(joining, {code: 'access_denied', detail: 'lobby_denied'});
  assert.deepEqual([call.snapshot.status, call.snapshot.endReason, call.snapshot.camera.enabled], ['ended', 'denied', false]);
});

test('a listener that throws does not stop the call or other listeners', {timeout}, async t => {
  const {call, join} = await setup(t);
  const reported: unknown[] = [];
  const native = globalThis.queueMicrotask;
  t.mock.method(globalThis, 'queueMicrotask', (task: () => void) => native(() => { try { task(); } catch (error) { reported.push(error); } }));
  let updates = 0;
  call.subscribe(() => { throw new Error('broken listener'); });
  call.subscribe(() => updates++);
  call.on('statusChanged', () => { throw new Error('broken event listener'); });
  await join();
  assert.equal(call.snapshot.status, 'joined');
  assert.ok(updates > 0 && reported.length > 1);
  await call.leave();
  await new Promise(resolve => setTimeout(resolve, 20));
});

test('choosing a device while it is off is remembered, and switches a device that is on', {timeout}, async t => {
  const stored = new Map<string, string>();
  const {call, join, media} = await setup(t, {call: {deviceStorage: {get: source => stored.get(source), set: (source, id) => { stored.set(source, id); }}}});
  await call.camera.setDevice('usb-camera');
  assert.deepEqual([media.captured.length, call.snapshot.camera.deviceId, stored.get('camera')], [0, 'usb-camera', 'usb-camera']);
  await join();
  await call.camera.enable();
  assert.equal(call.snapshot.camera.deviceId, 'usb-camera');
  await call.camera.setDevice('other-camera');
  assert.deepEqual([call.snapshot.camera.deviceId, media.live().length], ['other-camera', 1]);
  assert.deepEqual(call.snapshot.devices.cameras, [{id: 'video-device', label: 'Camera 1'}]);
});

function fakeElement() {
  let stream: {tracks: unknown[]} | null = null;
  return {
    muted: false, playsInline: false, paused: true, blocked: false, sink: '', ownerDocument: undefined,
    get srcObject() { return stream; }, set srcObject(next) { stream = next; },
    async play() { if (this.blocked) throw Object.assign(new Error('Blocked'), {name: 'NotAllowedError'}); this.paused = false; },
    pause() { this.paused = true; },
    async setSinkId(id: string) { this.sink = id; },
    getBoundingClientRect: () => ({width: 300, height: 200}),
  };
}
const asVideo = (element: ReturnType<typeof fakeElement>): HTMLVideoElement => element as never;
const shown = (element: ReturnType<typeof fakeElement>) => element.srcObject?.tracks[0];
const cameras = {producers: [
  {id: 'p-cam', kind: 'video', source: 'camera', connection: 'c-bob'}, {id: 'p-carol', kind: 'video', source: 'camera', connection: 'c-carol'},
]};

test('attached video asks for the cameras on screen and follows the track', {timeout}, async t => {
  const {call, join, engine, gateway, until} = await setup(t, {join: cameras, reply: (method, data) => method === 'setReceiverDemand' ? {revision: data.revision} : undefined});
  const own = fakeElement(), remote = fakeElement();
  await call.camera.enable();
  call.video.attach(asVideo(own), ME);
  assert.equal(shown(own), call.snapshot.camera.track);
  const stop = call.video.attach(asVideo(remote), 'c-bob');
  await join();
  const track = new FakeTrack('video');
  engine.onTrack(track, 'p-cam', 'c-bob');
  await until(() => call.snapshot.participants[1]?.camera.track !== undefined);
  assert.equal(shown(remote), track);
  await until(() => gateway.count('setReceiverDemand') > 0 || (setTimeout(() => call.clearError(), 50), false));
  const demand = () => gateway.requests.findLast(row => row.method === 'setReceiverDemand')?.data;
  assert.deepEqual(demand().visible.map((row: {producerId: string}) => row.producerId), ['p-cam']);
  await call.video.pin('c-carol');
  assert.deepEqual(call.snapshot.pinnedIds, []);
  stop();
  assert.equal(shown(remote), undefined);
  assert.equal(shown(own), call.snapshot.camera.track);
});

test('a pinned camera is requested without attaching video', {timeout}, async t => {
  const {call, join, gateway} = await setup(t, {join: cameras, reply: (method, data) => method === 'setReceiverDemand' ? {revision: data.revision} : undefined});
  await join();
  await call.video.pin('c-bob');
  const demand = gateway.requests.findLast(row => row.method === 'setReceiverDemand')?.data;
  assert.deepEqual(demand.pins.map((row: {producerId: string}) => row.producerId), ['p-cam']);
  assert.deepEqual(demand.visible.map((row: {producerId: string}) => row.producerId), ['p-carol']);
  assert.deepEqual(call.snapshot.pinnedIds, ['c-bob']);
  await call.advanced.setLayerDemand({visible: [{publicationId: 'p-carol', spatialLayer: 1, temporalLayer: 2}]});
  assert.deepEqual(gateway.requests.findLast(row => row.method === 'setReceiverDemand')?.data.visible, [{producerId: 'p-carol', spatialLayer: 1, temporalLayer: 2}]);
});

test('the SDK plays remote audio and reports when the browser blocks it', {timeout}, async t => {
  const outputs: ReturnType<typeof fakeElement>[] = [];
  const native = globalThis.Audio;
  globalThis.Audio = class { constructor() { const element = fakeElement(); element.blocked = true; outputs.push(element); return element; } } as never;
  t.after(() => { globalThis.Audio = native; });
  const {call, join, engine, until} = await setup(t, {join: {producers: [{id: 'p-mic', kind: 'audio', source: 'mic', connection: 'c-bob'}]}});
  await join();
  const track = new FakeTrack('audio');
  engine.onTrack(track, 'p-mic', 'c-bob');
  await until(() => call.snapshot.speaker.blocked);
  assert.equal(shown(outputs[0]!), track);
  await assert.rejects(call.speaker.resume(), {code: 'permission_denied'});
  outputs[0]!.blocked = false;
  await call.speaker.resume();
  assert.deepEqual([call.snapshot.speaker.blocked, outputs[0]!.paused, outputs.length], [false, false, 1]);
  await call.leave();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shown(outputs[0]!), undefined);
});
