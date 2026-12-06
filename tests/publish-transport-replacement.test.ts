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
