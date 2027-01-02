import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/engine.js';

type SendStub = {
  id: string;
  closed?: boolean;
  produce: (opts?: unknown) => Promise<unknown>;
};

type CallInternals = {
  retained: Map<string, unknown>;
  publications: Map<string, {id: string}>;
  transports: {send?: SendStub};
  generation: number;
  replaceMediaTransport: (slot: string, generation: number) => Promise<void>;
};

function internals(call: Call): CallInternals {
  return call as never;
}

test('a publication in flight when the send transport is replaced continues on the replacement', async t => {
  if (!('MediaStream' in globalThis)) {
    Reflect.set(globalThis, 'MediaStream', class { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } });
    t.after(() => Reflect.deleteProperty(globalThis, 'MediaStream'));
  }
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'emitLocalTracks', () => {});
  Reflect.set(call, 'applySenderDemand', () => {});
  t.mock.method(call as never, 'request' as never, (async () => ({})) as never);
  t.mock.method(call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  let stopped = 0;
  const track = {kind: 'audio', readyState: 'live', enabled: true, stop() { stopped++; }, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  (internals(call).retained).set('mic', track);

  const produced: string[] = [];
  const replacement: SendStub = {id: 'send-2', closed: false, async produce() {
    produced.push('send-2');
    return {id: 'producer-2', kind: 'audio', track, on() {}, close() {}};
  }};
  let send: SendStub | undefined = {id: 'send-1', closed: false, async produce() {
    produced.push('send-1');
    send = replacement;
    throw Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'});
  }};
  t.mock.getter(internals(call).transports, 'send', () => send);

  const published = await call.publish('mic');
  assert.equal(published, track);
  assert.deepEqual(produced, ['send-1', 'send-2'], 'the publication moves to the replacement transport');
  assert.equal(internals(call).publications.get('mic')?.id, 'producer-2');
  assert.equal(stopped, 0, 'the captured track is kept');
});

test('a publication waits out a send transport replacement that has detached the old transport', async t => {
  if (!('MediaStream' in globalThis)) {
    Reflect.set(globalThis, 'MediaStream', class { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } });
    t.after(() => Reflect.deleteProperty(globalThis, 'MediaStream'));
  }
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'emitLocalTracks', () => {});
  Reflect.set(call, 'applySenderDemand', () => {});
  t.mock.method(call as never, 'request' as never, (async () => ({})) as never);
  t.mock.method(call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  const track = {kind: 'video', readyState: 'live', enabled: true, stop() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  internals(call).retained.set('camera', track);

  let stopQueue!: (error: Error) => void;
  const replacement: SendStub = {id: 'send-2', async produce() { return {id: 'producer-2', kind: 'video', track, on() {}, close() {}}; }};
  let send: SendStub | undefined = {id: 'send-1', produce: () => new Promise((_, reject) => { stopQueue = reject; })};
  const lifecycle = internals(call).transports;
  t.mock.getter(lifecycle, 'send', () => send);
  t.mock.method(lifecycle, 'replace' as never, (async (_slot: string, _generation: number, releaseMedia: () => void) => {
    releaseMedia();
    send = undefined;
    stopQueue(Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'}));
    await new Promise(resolve => setTimeout(resolve, 20));
    send = replacement;
    return replacement;
  }) as never);

  const published = call.publish('camera');
  await new Promise(resolve => setImmediate(resolve));
  const replaceMediaTransport = internals(call).replaceMediaTransport;
  await Promise.all([replaceMediaTransport.call(call, 'send', internals(call).generation), published]);
  assert.equal(await published, track);
  assert.equal(internals(call).publications.get('camera')?.id, 'producer-2');
});

function replacing(t: import('node:test').TestContext) {
  if (!('MediaStream' in globalThis)) {
    Reflect.set(globalThis, 'MediaStream', class { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } });
    t.after(() => Reflect.deleteProperty(globalThis, 'MediaStream'));
  }
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'emitLocalTracks', () => {});
  Reflect.set(call, 'applySenderDemand', () => {});
  t.mock.method(call as never, 'request' as never, (async () => ({})) as never);
  let stopped = 0;
  const track = {kind: 'video', readyState: 'live', enabled: true, stop() { stopped++; this.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  const retained = internals(call).retained;
  retained.set('camera', track);
  const produced: string[] = [];
  const replacement: SendStub = {id: 'send-2', async produce() { produced.push('send-2'); return {id: 'producer-2', kind: 'video', track, on() {}, close() {}}; }};
  let finish!: () => void;
  let send: SendStub | undefined = {id: 'send-1', async produce() {
    produced.push('send-1');
    send = undefined;
    Reflect.set(call, 'sendReplacement', new Promise<void>(resolve => { finish = resolve; }));
    throw Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'});
  }};
  t.mock.getter(internals(call).transports, 'send', () => send);
  const settle = async (ok: boolean) => { await new Promise(resolve => setTimeout(resolve, 5)); if (ok) send = replacement; finish(); };
  return {call, track, retained, produced, settle, stopped: () => stopped, detach: () => { send = undefined; Reflect.set(call, 'sendReplacement', new Promise<void>(resolve => { finish = resolve; })); }};
}

test('unpublishing while a publication waits for the replacement abandons it without capturing again', async t => {
  const f = replacing(t);
  t.mock.method(f.call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  const published = f.call.publish('camera');
  await new Promise(resolve => setTimeout(resolve, 1));
  await f.call.unpublish('camera');
  await f.settle(true);
  await assert.rejects(published, {code: 'obsolete_capture'});
  assert.deepEqual(f.produced, ['send-1'], 'nothing is produced after unpublish');
});

test('a failed send transport replacement releases the capture and reports the transport error', async t => {
  const f = replacing(t);
  t.mock.method(f.call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  const published = f.call.publish('camera');
  await f.settle(false);
  await assert.rejects(published, {name: 'AwaitQueueStoppedError'});
  assert.equal(f.retained.has('camera'), false, 'no capture is left retained');
  assert.equal(f.stopped(), 1, 'the captured track is stopped');
});

test('a publication started during a send transport replacement waits for it', async t => {
  const f = replacing(t);
  t.mock.method(f.call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  f.detach();
  const published = f.call.publish('camera');
  await f.settle(true);
  assert.equal(await published, f.track);
  assert.deepEqual(f.produced, ['send-2']);
});

test('a send transport replacement during input processing does not cancel the publication', async t => {
  const f = replacing(t);
  let detached = false;
  t.mock.method(f.call, 'processInput' as never, (async (_source: string, raw: unknown, current: () => boolean) => {
    if (!detached) { detached = true; f.detach(); }
    if (!current()) throw Object.assign(new Error('Processing cancelled'), {code: 'obsolete_capture'});
    return raw;
  }) as never);
  const published = f.call.publish('camera');
  await f.settle(true);
  assert.equal(await published, f.track);
  assert.deepEqual(f.produced, ['send-2']);
});
