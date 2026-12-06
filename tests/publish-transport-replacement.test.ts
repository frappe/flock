import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Call} from '../packages/core/src/index.js';

// Media health can replace the send transport while a publication is in
// flight. mediasoup-client then rejects the pending produce with
// AwaitQueueStoppedError. The publication belongs to the call, not to that
// transport, so it continues on the replacement with the same track.
test('a publication in flight when the send transport is replaced continues on the replacement', async t => {
  if (!('MediaStream' in globalThis)) {
    Reflect.set(globalThis, 'MediaStream', class { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } });
    t.after(() => Reflect.deleteProperty(globalThis, 'MediaStream'));
  }
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'emitLocalTracks', () => {});
  Reflect.set(call, 'applySenderDemand', () => {});
  t.mock.method(call, 'request', async () => ({}));
  t.mock.method(call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  let stopped = 0;
  const track = {kind: 'audio', readyState: 'live', enabled: true, stop() { stopped++; }, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  (Reflect.get(call, 'retained') as Map<string, unknown>).set('mic', track);

  const produced: string[] = [];
  const replacement = {id: 'send-2', closed: false, async produce() {
    produced.push('send-2');
    return {id: 'producer-2', kind: 'audio', track, on() {}, close() {}};
  }};
  let send: {id: string} = {id: 'send-1', closed: false, async produce() {
    produced.push('send-1');
    send = replacement;
    throw Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'});
  }} as never;
  t.mock.getter(Reflect.get(call, 'transports'), 'send', () => send);

  const published = await call.publish('mic');
  assert.equal(published, track);
  assert.deepEqual(produced, ['send-1', 'send-2'], 'the publication moves to the replacement transport');
  assert.equal((Reflect.get(call, 'publications') as Map<string, {id: string}>).get('mic')?.id, 'producer-2');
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
  t.mock.method(call, 'request', async () => ({}));
  t.mock.method(call, 'processInput' as never, (async (_source: string, raw: unknown) => raw) as never);
  const track = {kind: 'video', readyState: 'live', enabled: true, stop() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  (Reflect.get(call, 'retained') as Map<string, unknown>).set('camera', track);

  let stopQueue!: (error: Error) => void;
  const replacement = {id: 'send-2', async produce() { return {id: 'producer-2', kind: 'video', track, on() {}, close() {}}; }};
  let send: unknown = {id: 'send-1', produce: () => new Promise((_, reject) => { stopQueue = reject; })};
  const lifecycle = Reflect.get(call, 'transports');
  t.mock.getter(lifecycle, 'send', () => send);
  // As TransportLifecycle.replace: detach and close the old send transport,
  // then allocate the replacement asynchronously.
  t.mock.method(lifecycle, 'replace', async (_slot: string, _generation: number, releaseMedia: () => void) => {
    releaseMedia();
    send = undefined;
    stopQueue(Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'}));
    await new Promise(resolve => setTimeout(resolve, 20));
    send = replacement;
    return replacement;
  });

  const published = call.publish('camera');
  await new Promise(resolve => setImmediate(resolve));
  const replaceMediaTransport = Reflect.get(call, 'replaceMediaTransport') as (slot: string, generation: number) => Promise<void>;
  await Promise.all([replaceMediaTransport.call(call, 'send', Reflect.get(call, 'generation')), published]);
  assert.equal(await published, track);
  assert.equal((Reflect.get(call, 'publications') as Map<string, {id: string}>).get('camera')?.id, 'producer-2');
});

// Shared fixture: a joined call publishing a camera whose first send
// transport is detached mid-produce, with the replacement under test control.
function replacing(t: import('node:test').TestContext) {
  if (!('MediaStream' in globalThis)) {
    Reflect.set(globalThis, 'MediaStream', class { constructor(private tracks: unknown[]) {} getTracks() { return this.tracks; } });
    t.after(() => Reflect.deleteProperty(globalThis, 'MediaStream'));
  }
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'emitLocalTracks', () => {});
  Reflect.set(call, 'applySenderDemand', () => {});
  t.mock.method(call, 'request', async () => ({}));
  let stopped = 0;
  const track = {kind: 'video', readyState: 'live', enabled: true, stop() { stopped++; this.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; }};
  const retained = Reflect.get(call, 'retained') as Map<string, unknown>;
  retained.set('camera', track);
  const produced: string[] = [];
  const replacement = {id: 'send-2', async produce() { produced.push('send-2'); return {id: 'producer-2', kind: 'video', track, on() {}, close() {}}; }};
  let finish!: () => void;
  let send: unknown = {id: 'send-1', async produce() {
    produced.push('send-1');
    send = undefined;
    Reflect.set(call, 'sendReplacement', new Promise<void>(resolve => { finish = resolve; }));
    throw Object.assign(new Error('queue stopped'), {name: 'AwaitQueueStoppedError'});
  }};
  t.mock.getter(Reflect.get(call, 'transports'), 'send', () => send);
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
