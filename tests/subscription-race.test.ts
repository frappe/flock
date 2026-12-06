import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AuthorizationError, Call} from '../packages/core/src/index.js';

// The gateway can close a fresh consumer before the receiver resumes it: a
// concurrent consume evicts a warm audio slot, or speaker selection moves on.
// That loss is transient and must not exclude the producer until renewal.
function joinedCall(t: import('node:test').TestContext, resume: (attempt: number) => unknown) {
  const call = new Call();
  const requests: string[] = [];
  const errors: Error[] = [];
  let consumes = 0, resumes = 0;
  call.onError = error => errors.push(error);
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'actions', new Set(['subscribe']));
  const recv = {id: 'recv', closed: false, async consume(options: {id: string}) {
    return {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() { this.closed = true; }};
  }};
  const lifecycle = Reflect.get(call, 'transports');
  t.mock.method(lifecycle, 'receive', () => recv);
  t.mock.getter(lifecycle, 'rtpCapabilities', () => ({}));
  t.mock.method(call, 'request', async (method: string) => {
    requests.push(method);
    if (method === 'consume') return {id: `consumer-${++consumes}`, producerId: 'speaker', kind: 'audio', rtpParameters: {}};
    if (method === 'resume') return resume(++resumes);
    return {};
  });
  const subscribe = (id: string) => (Reflect.get(call, 'subscribe') as (id: string, connection: string, kind: string) => void).call(call, id, 'remote', 'audio');
  return {call, requests, errors, subscribe, consumers: () => Reflect.get(call, 'consumers') as Map<string, {id: string}>,
    exhausted: () => Reflect.get(call, 'exhaustedSubscriptions') as Set<string>};
}

test('a consumer closed by the gateway before resume is retried, not exhausted until renewal', async t => {
  const f = joinedCall(t, attempt => {
    if (attempt === 1) throw new AuthorizationError('scope_mismatch', 'Unknown consumer');
    return {};
  });
  f.subscribe('speaker');
  await Reflect.get(f.call, 'subscriptions');
  assert.equal(f.exhausted().has('speaker'), false, 'the producer stays subscribable');
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2', 'the retry delivers a fresh consumer');
  assert.deepEqual(f.errors, [], 'a transient eviction is not reported to the app');
  assert.deepEqual(f.requests, ['consume', 'resume', 'closeConsumer', 'consume', 'resume']);
});

test('repeated loss before resume stays within the existing retry budget', async t => {
  const f = joinedCall(t, () => { throw new AuthorizationError('scope_mismatch', 'Unknown consumer'); });
  f.subscribe('speaker');
  await Reflect.get(f.call, 'subscriptions');
  assert.equal(f.consumers().has('speaker'), false);
  assert.equal(f.requests.filter(m => m === 'consume').length, 3, 'retries stay within the existing budget');
});

// A rejected receive offer leaves mediasoup-client's remote SDP ahead of the
// RTCPeerConnection, so every later consume on that transport fails too. Seen
// once in a 50-person run: "Failed to set up audio demuxing for mid='286'".
test('a receive transport that rejects its remote offer is replaced instead of exhausting producers', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = Reflect.get(f.call, 'transports');
  const recv = lifecycle.receive('audio');
  t.mock.method(recv, 'consume', async () => {
    throw Object.assign(new Error("Failed to execute 'setRemoteDescription' on 'RTCPeerConnection': Failed to set up audio demuxing for mid='286'."), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  const replaced: string[] = [];
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async (slot: string) => { replaced.push(slot); }) as never);
  f.subscribe('speaker');
  await Reflect.get(f.call, 'subscriptions');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replaced, ['recv'], 'the broken receive transport is replaced once');
  assert.equal(f.exhausted().has('speaker'), false, 'the producer is resubscribed on the replacement');
  assert.equal(f.requests.filter(m => m === 'consume').length, 1, 'no retries on the broken transport');
});

test('a rejected remote offer on a transport that cannot be replaced is still reported', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = Reflect.get(f.call, 'transports');
  t.mock.method(lifecycle.receive('audio'), 'consume', async () => {
    throw Object.assign(new Error('Failed to set up audio demuxing'), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => false);
  const replaced: string[] = [];
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async (slot: string) => { replaced.push(slot); }) as never);
  f.subscribe('speaker');
  await Reflect.get(f.call, 'subscriptions');
  assert.deepEqual(replaced, [], 'no replacement is attempted past its budget');
  assert.equal(f.exhausted().has('speaker'), true);
  assert.equal(f.errors.length, 1, 'the failure stays visible to the app');
});

// MEET-60: record which demux criterion the rejected offer collided with, so
// the next large run can name the cause. The report stays enumerated: no SDP,
// mids, SSRCs or IDs leave the SDK.
test('a rejected receive offer is classified in the problem report without identifiers', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = Reflect.get(f.call, 'transports');
  t.mock.method(lifecycle.receive('audio'), 'consume', async () => {
    throw Object.assign(new Error("Failed to set up audio demuxing for mid='7'."), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async () => {}) as never);
  t.mock.method(f.call, 'request', async (method: string) => method === 'consume'
    ? {id: 'consumer-new', producerId: 'speaker', kind: 'audio', rtpParameters: {mid: '7', encodings: [{ssrc: 1111}]}} : {});
  f.consumers().set('earlier', {id: 'consumer-old', kind: 'audio', closed: false, rtpParameters: {mid: '7', encodings: [{ssrc: 2222}]}} as never);
  f.subscribe('speaker');
  await Reflect.get(f.call, 'subscriptions');
  f.consumers().clear();
  const report = await f.call.createProblemReport();
  assert.deepEqual(JSON.parse(report).receiveOfferRejections.map(({at, ...rest}: {at: number}) => rest),
    [{kind: 'audio', conflict: 'mid', liveConsumers: 1}]);
  assert.equal(report.includes('consumer-old'), false);
  assert.equal(report.includes('2222'), false);
});
