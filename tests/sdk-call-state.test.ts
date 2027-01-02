import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {test, type TestContext} from 'node:test';
import {WebSocketServer} from 'ws';
import {AuthorizationError, Call, MeetingSession, type JoinGrant} from '@frappe/finch/legacy';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const grant: JoinGrant = {token: 'token', project: 'p', room: 'r', session: 's', incarnation: 1};

class FakeTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  contentHint = '';
  constructor(readonly kind: 'audio' | 'video') { super(); }
  stop() { this.readyState = 'ended'; }
  getSettings() { return {deviceId: this.kind + '-device'}; }
}

type CallOptions = ConstructorParameters<typeof Call>[0];
type Internals = {createMediaDevice: () => Promise<unknown>; failAuthority: (error: AuthorizationError) => void};
const internals = (call: Call): Internals => call as never;

async function gateway(t: TestContext, options: CallOptions = {}, reply: (method: string, data: any) => unknown = () => undefined) {
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const requests: string[] = [];
  const held = new Set<string>();
  server.on('connection', socket => socket.on('message', raw => {
    const {id, method, data} = JSON.parse(decodeRawData(raw));
    requests.push(method);
    if (held.has(method)) return;
    const joined = {actions: ['publish_audio', 'publish_video'], connection: 'me', session: 's', incarnation: 1, rtpCapabilities: {codecs: []}, iceServers: []};
    socket.send(JSON.stringify({id, result: reply(method, data) ?? (method === 'join' ? joined : {id: 'server-id'})}));
  }));
  const call = new Call(options);
  internals(call).createMediaDevice = async () => {
    const send = Object.assign(new EventEmitter(), {
      id: 'send', direction: 'send', closed: false, connectionState: 'connected', observer: new EventEmitter(),
      close() { this.closed = true; this.observer.emit('close'); },
      async produce({track}: {track: FakeTrack}) {
        return Object.assign(new EventEmitter(), {
          id: 'producer-' + track.kind, kind: track.kind, track, closed: false, paused: false, rtpParameters: {codecs: [], encodings: []},
          close() { this.closed = true; }, pause() { this.paused = true; }, resume() { this.paused = false; },
        });
      },
    });
    return {handlerName: 'Chrome111', rtpCapabilities: {codecs: []}, sendRtpCapabilities: {codecs: []}, load: async () => {}, createSendTransport: () => send};
  };
  t.after(async () => {
    held.clear();
    await call.leave().catch(() => {});
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const url = 'ws://127.0.0.1:' + address.port;
  return {
    call, url, requests, held,
    drop() { for (const client of server.clients) client.close(1001, 'gateway_shutdown'); },
    async join() { await call.connect(url); await call.join(grant); },
    async reconnected(work: () => void) {
      const states: unknown[] = [];
      const done = new Promise<void>(resolve => {
        call.onRecoveryChange = state => {
          states.push(state);
          if (state === undefined || state === 'exhausted' || state === 'authority_required') resolve();
        };
      });
      work();
      await done;
      return states;
    },
  };
}

function devices(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  const denied = new Set<string>();
  const captured: FakeTrack[] = [];
  const constraints: MediaStreamConstraints[] = [];
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: 'test', mediaDevices: {
    addEventListener() {}, removeEventListener() {},
    enumerateDevices: async () => [],
    getUserMedia: async (request: MediaStreamConstraints) => {
      const kind = request.video ? 'video' : 'audio';
      constraints.push(request);
      if (denied.has(kind)) throw Object.assign(new Error('Permission denied'), {name: 'NotAllowedError'});
      const track = new FakeTrack(kind);
      captured.push(track);
      return {getTracks: () => [track]};
    },
  }}});
  t.after(() => Object.defineProperty(globalThis, 'navigator', original));
  return {denied, captured, constraints};
}

const recovery = (freshGrant: NonNullable<NonNullable<CallOptions>['recovery']>['freshGrant'] = async () => grant) =>
  ({recovery: {recapture: true, reconnectBudgetMs: 4000, freshGrant}});

test('a camera that never turned on stays off after a reconnect', {timeout: 10_000}, async t => {
  const media = devices(t);
  const {call, requests, drop, join, reconnected} = await gateway(t, recovery());
  await join();
  await call.publish('mic');
  media.denied.add('video');
  await assert.rejects(call.publish('camera'), {name: 'NotAllowedError'});
  media.denied.clear();
  assert.deepEqual(await reconnected(drop), ['recovering', 'media_pending', undefined]);
  assert.deepEqual(Object.keys(call.localTracks()), ['mic']);
  assert.equal(requests.filter(method => method === 'join').length, 2);
  assert.equal(media.captured.filter(track => track.kind === 'video').length, 0);
});

test('a camera that cannot restart is reported without ending the call', {timeout: 10_000}, async t => {
  const media = devices(t);
  const {call, requests, drop, join, reconnected} = await gateway(t, recovery());
  await join();
  await call.publish('camera');
  await call.publish('mic');
  const errors: string[] = [];
  call.onError = error => errors.push(error.name);
  media.denied.add('video');
  assert.deepEqual(await reconnected(drop), ['recovering', 'media_pending', undefined]);
  assert.equal(call.state, 'joined');
  assert.deepEqual(errors, ['NotAllowedError']);
  assert.deepEqual(Object.keys(call.localTracks()), ['mic']);
  assert.equal(requests.filter(method => method === 'join').length, 2);
});

test('a camera from a closed call does not turn on in the next one', {timeout: 10_000}, async t => {
  const media = devices(t);
  const {call, drop, join, reconnected} = await gateway(t, recovery());
  await join();
  await call.publish('camera');
  internals(call).failAuthority(new AuthorizationError('removed', 'Removed'));
  assert.equal(call.state, 'closed');
  await join();
  await reconnected(drop);
  assert.equal(call.state, 'joined');
  assert.deepEqual(call.localTracks(), {});
  assert.equal(media.captured.length, 1);
});

test('leaving stops the camera and microphone before the server answers', {timeout: 10_000}, async t => {
  const media = devices(t);
  const {call, held, join} = await gateway(t, {requestTimeoutMs: 300});
  await join();
  await call.publish('camera');
  await call.publish('mic');
  held.add('leave');
  const leaving = call.leave();
  assert.deepEqual(media.captured.map(track => track.readyState), ['ended', 'ended']);
  await assert.rejects(leaving, {code: 'request_timeout'});
  assert.equal(call.state, 'closed');
});

test('a grant renewal stops waiting when the call ends or the app is too slow', {timeout: 10_000}, async t => {
  const signals: AbortSignal[] = [];
  const {call, join} = await gateway(t, recovery((_reason, signal) => {
    signals.push(signal!);
    return new Promise(() => {});
  }));
  await join();
  const first = call.renew();
  await call.leave();
  await first;
  assert.equal(signals[0]?.aborted, true);
  await join();
  t.mock.timers.enable({apis: ['setTimeout']});
  const second = call.renew();
  const rejected = assert.rejects(second, {code: 'request_timeout'});
  assert.equal(signals.length, 2);
  t.mock.timers.tick(15_000);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(15_000);
  await rejected;
  assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true]);
  t.mock.timers.reset();
});

test('preview works when device storage is unavailable', async t => {
  devices(t);
  const blocked = () => { throw new Error('Storage is blocked'); };
  const call = new Call({deviceStorage: {get: blocked, set: blocked}});
  const track = await call.preview('mic');
  assert.equal(track.readyState, 'live');
  assert.equal(call.localTracks().mic, track);
  call.releasePreview();
});

test('a room data write succeeds once the server accepts it, even when reading is denied', {timeout: 10_000}, async t => {
  const entry = {sequence: 1, id: 'e', time: 1, subject: 'me', connection: 'me', channel: 'chat', value: 'hi'};
  const {call, join} = await gateway(t, {}, method => method === 'roomDataWrite' ? entry : undefined);
  await join();
  t.mock.method(call.roomData, 'sync', async () => { throw new AuthorizationError('action_denied', 'Denied'); });
  assert.deepEqual(await call.roomData.write({channel: 'chat', value: 'hi'}), entry);
});

test('admitting everyone sends no empty request and at most 100 people at a time', {timeout: 10_000}, async t => {
  let waiting = 0;
  const batches: number[] = [];
  const {call, join} = await gateway(t, {}, (method, data) => {
    if (method === 'lobbySnapshot') return {waiting: Array.from({length: waiting}, (_, index) => ({id: 'e' + index, revision: 1}))};
    if (method === 'decideLobby') { batches.push(data.entries.length); return {}; }
    return undefined;
  });
  await join();
  await call.admitAll();
  assert.deepEqual(batches, []);
  waiting = 230;
  await call.admitAll();
  assert.deepEqual(batches, [100, 100, 30]);
});

test('choosing a device while the source is off only remembers it', {timeout: 10_000}, async t => {
  const media = devices(t);
  const {call, url, requests} = await gateway(t);
  const session = new MeetingSession(call);
  await session.join(url, grant);
  await session.selectDevice('camera', 'chosen-camera');
  assert.equal(media.captured.length, 0);
  assert.equal(requests.includes('produce'), false);
  assert.equal(session.getSnapshot().error, undefined);
  await session.setSource('camera', true);
  const video = media.constraints[0]?.video;
  assert.ok(typeof video === 'object');
  assert.deepEqual(video.deviceId, {ideal: 'chosen-camera'});
  await session.leave();
});
