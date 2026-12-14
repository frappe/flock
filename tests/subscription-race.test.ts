import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AuthorizationError, Call, FinchError} from '../packages/core/src/index.js';

type SignalSocket = {readyState: number; close(): void; onmessage?: (event: {data: string}) => void};

type CallInternals = {
  bindSignalMessages: (socket: SignalSocket) => void;
  transports: {
    receive: (kind?: string) => {consume: (options: unknown) => Promise<unknown>};
    receiveSlot: (kind?: string) => string;
    canReplace: (slot: string) => boolean;
    rtpCapabilities: unknown;
    transports: Record<string, unknown>;
  };
  request: (method: string, data?: unknown) => Promise<unknown>;
  policySelection: Map<string, boolean>;
  policyPaused: Set<string>;
  pendingConsumerCloses: Set<string>;
  pendingProducerCloses: Set<string>;
  pendingSubscriptions: Map<string, Promise<void>>;
  recoveryEpoch: number;
  reconcileInventory: (epoch: number, producers: ReadonlySet<string>, consumers: ReadonlySet<string>, transports: ReadonlySet<string>, timeoutMs: number) => Promise<void>;
  consumers: Map<string, {id: string; kind?: string; closed?: boolean; rtpParameters?: unknown}>;
  exhaustedSubscriptions: Set<string>;
  subscriptions: Promise<void>;
  subscribe: (id: string, connection: string, kind: string) => void;
  dispose: () => void;
  subscriptionEvictions: Map<string, number>;
  scheduleRenewal: (authorityDeadline: number) => void;
  authorityDeadlineFrom: (reply: {expires_at: number; expires_in?: number}) => number;
  authorityDeadline: number;
  renewalTimer: ReturnType<typeof setTimeout>;
};

function internals(call: Call): CallInternals {
  return call as never;
}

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
  const lifecycle = internals(call).transports;
  t.mock.method(lifecycle, 'receive', () => recv as never);
  t.mock.getter(lifecycle, 'rtpCapabilities', () => ({}));
  t.mock.method(call as never, 'request' as never, (async (method: string) => {
    requests.push(method);
    if (method === 'consume') return {id: `consumer-${++consumes}`, producerId: 'speaker', kind: 'audio', rtpParameters: {}};
    if (method === 'resume') return resume(++resumes);
    return {};
  }) as never);
  const subscribe = (id: string) => internals(call).subscribe.call(call, id, 'remote', 'audio');
  return {call, requests, errors, subscribe, consumers: () => internals(call).consumers,
    exhausted: () => internals(call).exhaustedSubscriptions};
}

test('a consumer closed by the gateway before resume is retried, not exhausted until renewal', async t => {
  const f = joinedCall(t, attempt => {
    if (attempt === 1) throw new FinchError('consumer_closed', 'Consumer closed before readiness');
    return {};
  });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  assert.equal(f.exhausted().has('speaker'), false, 'the producer stays subscribable');
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2', 'the retry delivers a fresh consumer');
  assert.deepEqual(f.errors, [], 'a transient eviction is not reported to the app');
  assert.deepEqual(f.requests, ['consume', 'resume', 'closeConsumer', 'consume', 'resume']);
});

function signaled(f: ReturnType<typeof joinedCall>) {
  const socket: SignalSocket = {readyState: 1, close() {}};
  Reflect.set(f.call, 'socket', socket);
  internals(f.call).bindSignalMessages.call(f.call, socket);
  return (event: 'receiverEvicted' | 'receiverPolicy' | 'producerClosed' | 'producer', data: {producerId?: string; id?: string; selected?: boolean; connection?: string; kind?: string; expected?: boolean}) => socket.onmessage?.({data: JSON.stringify({event, data})});
}

test('a policy eviction before resume leaves the startup barrier and resubscribes outside it', async t => {
  let signal!: ReturnType<typeof signaled>;
  let release!: () => void;
  const f = joinedCall(t, attempt => {
    if (attempt === 1) {
      signal('receiverEvicted', {producerId: 'speaker'});
      throw new FinchError('consumer_closed', 'Consumer closed before readiness');
    }
    return new Promise<void>(resolve => { release = resolve; });
  });
  signal = signaled(f);
  const startedAt = performance.now();
  f.subscribe('speaker');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    internals(f.call).subscriptions.then(() => true),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
  ]).finally(() => clearTimeout(timer));
  assert.ok(settled, 'the barrier does not wait for the resubscription');
  assert.ok(performance.now() - startedAt < 200, 'the barrier does not wait for a retry backoff');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.requests, ['consume', 'resume', 'consume', 'resume'], 'the gateway already closed the evicted Consumer');
  assert.equal(f.consumers().has('speaker'), false, 'the barrier resolved while the resubscription was still pending');
  release();
  await internals(f.call).subscriptions;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2', 'the producer is resubscribed');
  assert.equal(f.exhausted().has('speaker'), false);
  assert.deepEqual(f.errors, []);
});

test('an eviction followed by deselection stays unsubscribed without closing the evicted Consumer', async t => {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, () => ({}));
  signal = signaled(f);
  t.mock.method(internals(f.call).transports.receive('audio'), 'consume', async (options: {id: string}) => {
    signal('receiverEvicted', {producerId: 'speaker'});
    signal('receiverPolicy', {producerId: 'speaker', selected: false, connection: 'remote'});
    return {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}};
  });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.requests, ['consume'], 'no closeConsumer for a Consumer the gateway already evicted');
  assert.equal(f.consumers().has('speaker'), false);
  assert.deepEqual(f.errors, []);
});

test('a reselection while a deselected attempt cleans up ends subscribed', async t => {
  let signal!: ReturnType<typeof signaled>;
  let releaseClose!: () => void;
  let consumes = 0;
  const f = joinedCall(t, () => ({}));
  signal = signaled(f);
  const requests: string[] = [];
  t.mock.method(f.call as never, 'request' as never, (async (method: string) => {
    requests.push(method);
    if (method === 'consume') return {id: `consumer-${++consumes}`, producerId: 'speaker', kind: 'audio', rtpParameters: {}};
    if (method === 'closeConsumer') return new Promise<void>(resolve => { releaseClose = resolve; });
    return {};
  }) as never);
  t.mock.method(internals(f.call).transports.receive('audio'), 'consume', async (options: {id: string}) => {
    if (options.id === 'consumer-1') signal('receiverPolicy', {producerId: 'speaker', selected: false, connection: 'remote'});
    return {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}};
  });
  f.subscribe('speaker');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, ['consume', 'closeConsumer']);
  signal('receiverPolicy', {producerId: 'speaker', selected: true, connection: 'remote'});
  releaseClose();
  await internals(f.call).subscriptions;
  await new Promise(resolve => setImmediate(resolve));
  await internals(f.call).subscriptions;
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2', 'the reselected producer is subscribed');
  assert.deepEqual(f.errors, []);
});

function socketCall(t: import('node:test').TestContext, resumable: boolean) {
  const f = joinedCall(t, () => ({}));
  const sent: {id: number; method: string}[] = [];
  const socket = {readyState: 1, close() {}, send(raw: string) { sent.push(JSON.parse(raw)); }, onmessage: undefined as SignalSocket['onmessage']};
  Reflect.set(f.call, 'socket', socket);
  internals(f.call).bindSignalMessages.call(f.call, socket);
  Reflect.set(f.call, 'options', {requestTimeoutMs: 50});
  if (resumable) Reflect.set(f.call, 'resumeKey', 'resume-key');
  const original = internals(Call.prototype).request;
  t.mock.method(f.call as never, 'request' as never, ((method: string, data?: unknown) => original.call(f.call, method, data)) as never);
  t.mock.method(internals(f.call).transports.receive('audio'), 'consume', async (options: {id: string}) => {
    socket.onmessage?.({data: JSON.stringify({event: 'receiverPolicy', data: {producerId: 'speaker', selected: false, connection: 'remote'}})});
    return {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}};
  });
  const next = async (method: string, after = 0) => {
    for (let i = 0; i < 200; i++) {
      const found = sent.slice(after).find(m => m.method === method);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`no ${method} request`);
  };
  const reply = (id: number, result: unknown) => socket.onmessage?.({data: JSON.stringify({id, result})});
  return {f, sent, next, reply};
}

test('a closeConsumer that times out on a resumable session is closed by inventory reconciliation', async t => {
  const {f, sent, next, reply} = socketCall(t, true);
  f.subscribe('speaker');
  reply((await next('consume')).id, {id: 'consumer-1', producerId: 'speaker', kind: 'audio', rtpParameters: {}});
  const stalled = await next('closeConsumer');
  const inventory = await next('mediaInventory');
  reply(inventory.id, {producers: [], consumers: [{id: 'consumer-1', producerId: 'speaker'}], transports: []});
  const retry = await next('closeConsumer', sent.indexOf(stalled) + 1);
  reply(retry.id, {});
  reply(stalled.id, {});
  await internals(f.call).subscriptions;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(f.errors, [], 'the stalled cleanup does not end the call');
  assert.equal(f.call.state, 'joined');
  assert.deepEqual([...internals(f.call).pendingConsumerCloses], []);
});

test('a queued close is sent while the producer is being subscribed again, and kept until it succeeds', async t => {
  const {f, sent, next, reply} = socketCall(t, true);
  const call = internals(f.call);
  call.pendingConsumerCloses.add('consumer-old');
  call.pendingSubscriptions.set('speaker', new Promise(() => {}));
  const reconcile = async () => {
    const after = sent.length;
    const run = call.reconcileInventory.call(f.call, call.recoveryEpoch, new Set(), new Set(), new Set(), 50);
    reply((await next('mediaInventory', after)).id, {producers: [], consumers: [{id: 'consumer-old', producerId: 'speaker'}], transports: []});
    return {run, close: await next('closeConsumer', after)};
  };
  const failed = await reconcile();
  await failed.run;
  assert.deepEqual([...call.pendingConsumerCloses], ['consumer-old'], 'a close that timed out stays queued');
  const retried = await reconcile();
  reply(retried.close.id, {});
  await retried.run;
  assert.deepEqual([...call.pendingConsumerCloses], [], 'a close that succeeds leaves the queue');
});

test('a queued producer close stays queued until it succeeds', async t => {
  const {f, sent, next, reply} = socketCall(t, true);
  const call = internals(f.call);
  call.pendingProducerCloses.add('producer-old');
  const reconcile = async () => {
    const after = sent.length;
    const run = call.reconcileInventory.call(f.call, call.recoveryEpoch, new Set(), new Set(), new Set(), 50);
    reply((await next('mediaInventory', after)).id, {producers: [{id: 'producer-old', kind: 'video'}], consumers: [], transports: []});
    return {run, close: await next('closeProducer', after)};
  };
  await (await reconcile()).run;
  assert.deepEqual([...call.pendingProducerCloses], ['producer-old'], 'a close that timed out stays queued');
  const retried = await reconcile();
  reply(retried.close.id, {});
  await retried.run;
  assert.deepEqual([...call.pendingProducerCloses], []);
});

test('a consumer that commits while cleanup is closing another is left alone', async t => {
  const {f, sent, next, reply} = socketCall(t, true);
  const call = internals(f.call);
  call.pendingConsumerCloses.add('consumer-stale');
  call.pendingSubscriptions.set('speaker', new Promise(() => {}));
  const run = call.reconcileInventory.call(f.call, call.recoveryEpoch, new Set(), new Set(), new Set(), 1000);
  reply((await next('mediaInventory')).id, {producers: [], transports: [],
    consumers: [{id: 'consumer-stale', producerId: 'old'}, {id: 'consumer-new', producerId: 'speaker'}]});
  const close = await next('closeConsumer');
  call.consumers.set('speaker', {id: 'consumer-new', kind: 'video'});
  call.pendingSubscriptions.delete('speaker');
  reply(close.id, {});
  await run;
  assert.deepEqual(sent.filter(m => m.method === 'closeConsumer').length, 1, 'only the stale consumer is closed');
});

test('a closeConsumer timeout still ends a call that cannot resume', async t => {
  const {f, next, reply} = socketCall(t, false);
  f.subscribe('speaker');
  reply((await next('consume')).id, {id: 'consumer-1', producerId: 'speaker', kind: 'audio', rtpParameters: {}});
  await next('closeConsumer');
  await internals(f.call).subscriptions;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.errors.some(e => e instanceof FinchError && e.code === 'request_timeout'), true);
  assert.notEqual(f.call.state, 'joined');
});

test('repeated eviction before resume is bounded and reported', async t => {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, attempt => {
    if (attempt > 50) return {};
    signal('receiverEvicted', {producerId: 'speaker'});
    throw new FinchError('consumer_closed', 'Consumer closed before readiness');
  });
  signal = signaled(f);
  t.mock.timers.enable({apis: ['setTimeout']});
  f.subscribe('speaker');
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
  }
  await internals(f.call).subscriptions;
  assert.equal(f.requests.filter(m => m === 'consume').length, 6, 'evictions stop after a finite number of resubscriptions');
  assert.equal(f.exhausted().has('speaker'), true);
  assert.equal(f.errors.length, 1, 'the exhausted producer is reported to the app');
  assert.equal(f.consumers().has('speaker'), false);
});

async function settle(rounds = 10) {
  for (let i = 0; i < rounds; i++) await new Promise(resolve => setImmediate(resolve));
}

async function armedEvictionBackoff(t: import('node:test').TestContext) {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, attempt => {
    if (attempt > 3) return {};
    signal('receiverEvicted', {producerId: 'speaker'});
    throw new FinchError('consumer_closed', 'Consumer closed before readiness');
  });
  signal = signaled(f);
  const armed = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  f.subscribe('speaker');
  await settle();
  const backoff = armed.mock.calls.find(call => call.arguments[1] === 250)?.result as ReturnType<typeof setTimeout> | undefined;
  assert.ok(backoff, 'the third eviction arms a delayed resubscription');
  assert.equal(f.requests.filter(m => m === 'consume').length, 3);
  const wasCleared = () => cleared.mock.calls.some(call => call.arguments[0] === backoff);
  return {f, signal, backoff, wasCleared};
}

test('a delayed eviction resubscription does not hold the event loop open', async t => {
  const {backoff} = await armedEvictionBackoff(t);
  assert.equal(backoff.hasRef(), false);
});

test('dispose cancels a delayed eviction resubscription', async t => {
  const {f, wasCleared} = await armedEvictionBackoff(t);
  internals(f.call).dispose.call(f.call);
  assert.ok(wasCleared());
});

test('producerClosed cancels a delayed eviction resubscription', async t => {
  const {signal, wasCleared} = await armedEvictionBackoff(t);
  signal('producerClosed', {id: 'speaker'});
  assert.ok(wasCleared());
});

test('a policy change cancels a delayed eviction resubscription', async t => {
  const {signal, wasCleared} = await armedEvictionBackoff(t);
  signal('receiverPolicy', {producerId: 'speaker', selected: false, connection: 'remote'});
  assert.ok(wasCleared());
});

test('a routine renewal keeps a delayed eviction resubscription', async t => {
  const {f, wasCleared} = await armedEvictionBackoff(t);
  const route = {project: 'p', room: 'r', session: 's', incarnation: 1};
  Reflect.set(f.call, 'authorityRoute', route);
  Object.assign(internals(f.call).transports.transports, {recv: {id: 'recv', closed: false}});
  Reflect.set(f.call, 'options', {recovery: {freshGrant: async () => ({token: 'fresh', ...route})}});
  const request = internals(f.call).request;
  const expires = Math.floor(Date.now() / 1000) + 300;
  t.mock.method(f.call as never, 'request' as never, (async (method: string, data?: unknown) =>
    method === 'renew' ? {actions: ['subscribe'], expires_at: expires, relayUnavailable: true} : request.call(f.call, method, data)) as never);
  await f.call.renew();
  clearTimeout(internals(f.call).renewalTimer);
  assert.equal(wasCleared(), false);
  await new Promise(resolve => setTimeout(resolve, 300));
  await settle();
  assert.equal(f.requests.filter(m => m === 'consume').length, 4, 'the speaker is subscribed again after the backoff');
  assert.equal(f.consumers().has('speaker'), true);
});

const camera = (expected: boolean) => [{id: 'cam', connection: 'remote', kind: 'video', expected}];

function authorize(f: ReturnType<typeof joinedCall>, held?: string[]) {
  const route = {project: 'p', room: 'r', session: 's', incarnation: 1};
  Reflect.set(f.call, 'authorityRoute', route);
  Reflect.set(f.call, 'options', {recovery: {freshGrant: async () => ({token: 'fresh', ...route})}});
  if (held) Reflect.set(f.call, 'actions', new Set(held));
}

async function finished(f: ReturnType<typeof joinedCall>, renewal: Promise<void>) {
  await renewal;
  clearTimeout(internals(f.call).renewalTimer);
  await internals(f.call).subscriptions;
}

function renewing(t: import('node:test').TestContext, reply: Record<string, unknown>, held: string[] = []) {
  const f = joinedCall(t, () => ({}));
  const signal = signaled(f);
  authorize(f, held);
  Object.assign(internals(f.call).transports.transports, {recv: {id: 'recv', closed: false,
    getStats: async () => new Map(), updateIceServers: async () => {}, restartIce: async () => {}}});
  let restarted!: () => void, releaseIce!: () => void, releaseConsume!: () => void;
  const restarting = new Promise<void>(resolve => { restarted = resolve; });
  const ice = new Promise<void>(resolve => { releaseIce = resolve; });
  const consumeGate = new Promise<void>(resolve => { releaseConsume = resolve; });
  const request = internals(f.call).request;
  t.mock.method(f.call as never, 'request' as never, (async (method: string, data?: unknown) => {
    if (method === 'renew') return {expires_at: Math.floor(Date.now() / 1000) + 300, iceServers: [], ...reply};
    if (method === 'restartIce') { restarted(); await ice; return {}; }
    if (method === 'consume') await consumeGate;
    return request.call(f.call, method, data);
  }) as never);
  const finish = async (renewal: Promise<void>) => {
    releaseIce();
    await settle();
    releaseConsume();
    await finished(f, renewal);
  };
  return {f, signal, restarting, finish};
}

for (const [name, when, selected, expected, consumed] of [
  ['a grant during the ICE restart beats the renew reply', 'during', true, false, true],
  ['a deselection during the ICE restart beats the renew reply', 'during', false, true, false],
  ['a grant from before the renew reply yields to it', 'before', true, false, false],
  ['a deselection from before the renew reply yields to it', 'before', false, true, true],
] as const) test(name, async t => {
  const {f, signal, restarting, finish} = renewing(t, {actions: ['subscribe'], producers: camera(expected)});
  if (when === 'before') signal('receiverPolicy', {producerId: 'cam', selected, connection: 'remote'});
  const renewal = f.call.renew();
  if (when === 'during') { await restarting; signal('receiverPolicy', {producerId: 'cam', selected, connection: 'remote'}); }
  await finish(renewal);
  assert.equal(f.consumers().has('cam'), consumed);
});

test('a grant right behind the renew reply on the socket beats the reply', async t => {
  const f = joinedCall(t, () => ({}));
  const sent: {id: number; method: string}[] = [];
  const socket = {readyState: 1, close() {}, send(raw: string) { sent.push(JSON.parse(raw)); }, onmessage: undefined as SignalSocket['onmessage']};
  Reflect.set(f.call, 'socket', socket);
  internals(f.call).bindSignalMessages.call(f.call, socket);
  authorize(f, []);
  Object.assign(internals(f.call).transports.transports, {recv: {id: 'recv', closed: false}});
  const request = internals(f.call).request, original = internals(Call.prototype).request;
  t.mock.method(f.call as never, 'request' as never, ((method: string, data?: unknown) =>
    (method === 'renew' ? original : request).call(f.call, method, data)) as never);
  const renewal = f.call.renew();
  for (let i = 0; i < 50 && !sent.some(m => m.method === 'renew'); i++) await new Promise(resolve => setImmediate(resolve));
  const renew = sent.find(m => m.method === 'renew');
  assert.ok(renew);
  socket.onmessage?.({data: JSON.stringify({id: renew.id, result: {actions: ['subscribe'], expires_at: Math.floor(Date.now() / 1000) + 300, relayUnavailable: true, producers: camera(false)}})});
  socket.onmessage?.({data: JSON.stringify({event: 'receiverPolicy', data: {producerId: 'cam', selected: true, connection: 'remote'}})});
  await finished(f, renewal);
  assert.equal(f.consumers().has('cam'), true);
});

test('adding a receive transport on renewal follows the reply and replays later publications', async t => {
  const f = joinedCall(t, () => ({}));
  const signal = signaled(f);
  authorize(f);
  const lifecycle = internals(f.call).transports, recv = lifecycle.receive();
  let ready = false;
  t.mock.method(lifecycle, 'receive', () => (ready ? recv : undefined) as never);
  t.mock.method(lifecycle as never, 'expand' as never, (async (_reply: unknown, _actions: unknown, _generation: number, added: () => Promise<void>) => {
    signal('producer', {id: 'late', connection: 'remote', kind: 'video', expected: true});
    ready = true;
    await added();
  }) as never);
  signal('receiverPolicy', {producerId: 'cam', selected: true, connection: 'remote'});
  const request = internals(f.call).request;
  t.mock.method(f.call as never, 'request' as never, (async (method: string, data?: unknown) => method === 'renew'
    ? {actions: ['subscribe'], expires_at: Math.floor(Date.now() / 1000) + 300, relayUnavailable: true, producers: camera(false)}
    : request.call(f.call, method, data)) as never);
  await finished(f, f.call.renew());
  assert.equal(f.consumers().has('cam'), false);
  assert.equal(f.consumers().has('late'), true);
});

test('revoking subscribe forgets every stage selection', async t => {
  const {f, signal, finish} = renewing(t, {actions: []}, ['subscribe']);
  signal('receiverPolicy', {producerId: 'shown', selected: true, connection: 'remote'});
  signal('receiverPolicy', {producerId: 'hidden', selected: false, connection: 'remote'});
  await finish(f.call.renew());
  assert.equal(internals(f.call).policySelection.size, 0);
  assert.equal(internals(f.call).policyPaused.size, 0);
});

test('a superseded eviction backoff cannot bypass the next one', async t => {
  let signal!: ReturnType<typeof signaled>;
  let evictFourth!: () => void;
  const f = joinedCall(t, attempt => {
    if (attempt === 4) return new Promise((_, reject) => { evictFourth = () => {
      signal('receiverEvicted', {producerId: 'speaker'});
      reject(new FinchError('consumer_closed', 'Consumer closed before readiness'));
    }; });
    if (attempt > 4) return {};
    signal('receiverEvicted', {producerId: 'speaker'});
    throw new FinchError('consumer_closed', 'Consumer closed before readiness');
  });
  signal = signaled(f);
  t.mock.timers.enable({apis: ['setTimeout']});
  const consumes = () => f.requests.filter(m => m === 'consume').length;
  f.subscribe('speaker');
  await settle();
  assert.equal(consumes(), 3);
  t.mock.timers.tick(50);
  signal('receiverPolicy', {producerId: 'speaker', selected: true, connection: 'remote'});
  await settle();
  assert.equal(consumes(), 4);
  t.mock.timers.tick(50);
  evictFourth();
  await settle();
  t.mock.timers.tick(150);
  await settle();
  assert.equal(consumes(), 4, 'the earlier 250 ms backoff no longer fires');
  t.mock.timers.tick(350);
  await settle();
  assert.equal(consumes(), 5, 'the 500 ms backoff of the latest eviction resubscribes');
  await internals(f.call).subscriptions;
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-5');
  assert.deepEqual(f.errors, []);
});

test('an eviction unwinding after its producer closed is not counted again', async t => {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, () => {
    signal('receiverEvicted', {producerId: 'speaker'});
    signal('producerClosed', {id: 'speaker'});
    throw new FinchError('consumer_closed', 'Consumer closed before readiness');
  });
  signal = signaled(f);
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  await settle();
  assert.equal(internals(f.call).subscriptionEvictions.has('speaker'), false);
  assert.deepEqual(f.requests, ['consume', 'resume']);
});

test('an eviction unwinding after subscribe is revoked is neither counted nor reported', async t => {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, attempt => {
    signal('receiverEvicted', {producerId: 'speaker'});
    if (attempt === 6) Reflect.set(f.call, 'actions', new Set());
    throw new FinchError('consumer_closed', 'Consumer closed before readiness');
  });
  signal = signaled(f);
  t.mock.timers.enable({apis: ['setTimeout']});
  f.subscribe('speaker');
  for (let i = 0; i < 10; i++) {
    await settle(2);
    t.mock.timers.tick(1000);
  }
  await internals(f.call).subscriptions;
  assert.equal(f.requests.filter(m => m === 'consume').length, 6);
  assert.equal(f.exhausted().has('speaker'), false);
  assert.deepEqual(f.errors, []);
});

test('an attempt evicted during its consume reply skips the local offer', async t => {
  let signal!: ReturnType<typeof signaled>;
  let consumes = 0;
  const f = joinedCall(t, () => ({}));
  signal = signaled(f);
  const requests: string[] = [];
  t.mock.method(f.call as never, 'request' as never, (async (method: string) => {
    requests.push(method);
    if (method !== 'consume') return {};
    await Promise.resolve();
    if (++consumes === 1) signal('receiverEvicted', {producerId: 'speaker'});
    return {id: `consumer-${consumes}`, producerId: 'speaker', kind: 'audio', rtpParameters: {}};
  }) as never);
  const offered: string[] = [];
  t.mock.method(internals(f.call).transports.receive('audio'), 'consume', async (options: {id: string}) => {
    offered.push(options.id);
    return {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() {}};
  });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  await settle();
  await internals(f.call).subscriptions;
  assert.deepEqual(offered, ['consumer-2']);
  assert.deepEqual(requests, ['consume', 'consume', 'resume']);
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2');
});

test('an attempt evicted while its offer is applied skips resume and closes the local Consumer', async t => {
  let signal!: ReturnType<typeof signaled>;
  const f = joinedCall(t, () => ({}));
  signal = signaled(f);
  const local: {id: string; closed: boolean}[] = [];
  t.mock.method(internals(f.call).transports.receive('audio'), 'consume', async (options: {id: string}) => {
    if (options.id === 'consumer-1') signal('receiverEvicted', {producerId: 'speaker'});
    const consumer = {id: options.id, kind: 'audio', closed: false, track: {}, observer: {on() {}}, close() { this.closed = true; }};
    local.push(consumer);
    return consumer;
  });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  await settle();
  await internals(f.call).subscriptions;
  assert.deepEqual(f.requests, ['consume', 'consume', 'resume']);
  assert.equal(local[0]?.closed, true, 'the evicted local Consumer is closed');
  assert.equal(f.consumers().get('speaker')?.id, 'consumer-2');
});

test('repeated loss before resume stays within the existing retry budget', async t => {
  const f = joinedCall(t, () => { throw new FinchError('consumer_closed', 'Consumer closed before readiness'); });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  assert.equal(f.consumers().has('speaker'), false);
  assert.equal(f.requests.filter(m => m === 'consume').length, 3, 'retries stay within the existing budget');
});

test('genuine scope_mismatch during resume stays terminal', async t => {
  const f = joinedCall(t, () => { throw new AuthorizationError('scope_mismatch', 'Consumer not owned by connection'); });
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  assert.equal(f.exhausted().has('speaker'), true);
  assert.equal(f.requests.filter(m => m === 'consume').length, 1);
  assert.equal(f.errors.length, 1);
});

test('a receive transport that rejects its remote offer is replaced instead of exhausting producers', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = internals(f.call).transports;
  const recv = lifecycle.receive('audio');
  t.mock.method(recv, 'consume', async () => {
    throw Object.assign(new Error("Failed to execute 'setRemoteDescription' on 'RTCPeerConnection': Failed to set up audio demuxing for mid='286'."), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  const replaced: string[] = [];
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async (slot: string) => { replaced.push(slot); }) as never);
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(replaced, ['recv'], 'the broken receive transport is replaced once');
  assert.equal(f.exhausted().has('speaker'), false, 'the producer is resubscribed on the replacement');
  assert.equal(f.requests.filter(m => m === 'consume').length, 1, 'no retries on the broken transport');
});

test('a rejected remote offer on a transport that cannot be replaced is still reported', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = internals(f.call).transports;
  t.mock.method(lifecycle.receive('audio'), 'consume', async () => {
    throw Object.assign(new Error('Failed to set up audio demuxing'), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => false);
  const replaced: string[] = [];
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async (slot: string) => { replaced.push(slot); }) as never);
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  assert.deepEqual(replaced, [], 'no replacement is attempted past its budget');
  assert.equal(f.exhausted().has('speaker'), true);
  assert.equal(f.errors.length, 1, 'the failure stays visible to the app');
});

test('a rejected receive offer is classified in the problem report without identifiers', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = internals(f.call).transports;
  t.mock.method(lifecycle.receive('audio'), 'consume', async () => {
    throw Object.assign(new Error("Failed to set up audio demuxing for mid='7'."), {name: 'OperationError'});
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async () => {}) as never);
  t.mock.method(f.call as never, 'request' as never, (async (method: string) => method === 'consume'
    ? {id: 'consumer-new', producerId: 'speaker', kind: 'audio', rtpParameters: {mid: '7', encodings: [{ssrc: 1111}]}} : {}) as never);
  f.consumers().set('earlier', {id: 'consumer-old', kind: 'audio', closed: false, rtpParameters: {mid: '7', encodings: [{ssrc: 2222}]}});
  f.subscribe('speaker');
  await internals(f.call).subscriptions;
  f.consumers().clear();
  const report = await f.call.createProblemReport();
  assert.deepEqual(JSON.parse(report).receiveOfferRejections.map(({at: _at, ...rest}: {at: number}) => rest),
    [{kind: 'audio', conflict: 'mid', liveConsumers: 1}]);
  assert.equal(report.includes('consumer-old'), false);
  assert.equal(report.includes('2222'), false);
});

test('a slow consume reply holds the receive batch until every concurrent reply arrives', async t => {
  const call = new Call();
  Reflect.set(call, 'state', 'joined');
  Reflect.set(call, 'actions', new Set(['subscribe']));
  const consume: string[] = [];
  const replies = new Map<string, (id: string) => void>();
  const recv = {id: 'recv', closed: false, consume(options: {id: string}) {
    consume.push(options.id);
    return Promise.resolve({id: options.id, kind: 'audio', closed: false, track: {},
      observer: {on() {}}, close() {}});
  }};
  const lifecycle = internals(call).transports;
  t.mock.method(lifecycle, 'receive', () => recv as never);
  t.mock.getter(lifecycle, 'rtpCapabilities', () => ({}));
  t.mock.method(call as never, 'request' as never, ((method: string, data: {producerId: string}) => {
    if (method === 'consume') return new Promise(resolve => replies.set(data.producerId, id =>
      resolve({id, producerId: data.producerId, kind: 'audio', rtpParameters: {}})));
    return Promise.resolve({});
  }) as never);
  const subscribe = (id: string) => internals(call).subscribe.call(call, id, 'remote', 'audio');
  subscribe('first');
  subscribe('second');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(consume, [], 'no receive negotiation before the first reply settles');
  replies.get('first')!('consumer-1');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(consume, [], 'a settled reply waits for the other in-flight consume');
  replies.get('second')!('consumer-2');
  await internals(call).subscriptions;
  assert.deepEqual(consume, ['consumer-1', 'consumer-2'], 'both Consumers enter one mediasoup-client batch');
  assert.equal(internals(call).consumers.size, 2);
});

test('rejected offers coalesced into one receive batch are classified against each other', async t => {
  const f = joinedCall(t, () => ({}));
  const lifecycle = internals(f.call).transports;
  const pending: Array<(error: Error) => void> = [];
  t.mock.method(lifecycle.receive('audio'), 'consume', () => new Promise((_, reject) => {
    pending.push(reject);
    if (pending.length === 2) for (const fail of pending) fail(Object.assign(new Error('demux'), {name: 'OperationError'}));
  }));
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async () => {}) as never);
  let n = 0;
  t.mock.method(f.call as never, 'request' as never, (async (method: string) => method === 'consume'
    ? {id: `consumer-${++n}`, kind: 'video', rtpParameters: {mid: '9', encodings: [{ssrc: 100 + n}]}} : {}) as never);
  f.subscribe('first');
  f.subscribe('second');
  await internals(f.call).subscriptions;
  const report = JSON.parse(await f.call.createProblemReport());
  assert.deepEqual(report.receiveOfferRejections.map(({conflict, kind}: {conflict: string; kind: string}) => ({conflict, kind}))[0], {conflict: 'mid', kind: 'video'});
});

test('a rejected offer is classified against a consumer still waiting for resume', async t => {
  let release!: () => void;
  const f = joinedCall(t, () => new Promise<void>(resolve => { release = resolve; }));
  const lifecycle = internals(f.call).transports;
  let calls = 0;
  t.mock.method(lifecycle.receive('audio'), 'consume', async (options: unknown) => {
    const opts = options as {id: string; rtpParameters: unknown};
    if (++calls === 2) throw Object.assign(new Error('demux'), {name: 'OperationError'});
    const consumer = {id: opts.id, kind: 'audio', closed: false, rtpParameters: opts.rtpParameters, track: {}, observer: {on() {}}, close() { consumer.closed = true; }};
    return consumer;
  });
  t.mock.method(lifecycle, 'receiveSlot', () => 'recv');
  t.mock.method(lifecycle, 'canReplace', () => true);
  t.mock.method(f.call, 'replaceMediaTransport' as never, (async () => {}) as never);
  let n = 0;
  t.mock.method(f.call as never, 'request' as never, (async (method: string) => {
    if (method === 'consume') return {id: `consumer-${++n}`, kind: 'audio', rtpParameters: {mid: '4', encodings: [{ssrc: 200 + n}]}};
    if (method === 'resume') return new Promise<void>(resolve => { release = resolve; });
    return {};
  }) as never);
  f.subscribe('first');
  await new Promise(resolve => setTimeout(resolve, 5));
  f.subscribe('second');
  await new Promise(resolve => setTimeout(resolve, 5));
  release();
  await internals(f.call).subscriptions;
  f.consumers().clear();
  const report = JSON.parse(await f.call.createProblemReport());
  assert.equal(report.receiveOfferRejections[0].conflict, 'mid');
});

test('renewal keeps the authority expiry while signaling is resuming', () => {
  const call = new Call({recovery: {freshGrant: async () => ({token: 'fresh'})}} as never);
  Reflect.set(call, 'resumingSignal', true);
  const deadline = performance.now() + 300_000;
  internals(call).scheduleRenewal.call(call, deadline);
  assert.equal(internals(call).authorityDeadline, deadline);
  clearTimeout(internals(call).renewalTimer);
});

test('renewal counts down expires_in when the browser clock is behind', (t) => {
  const call = new Call({recovery: {freshGrant: async () => ({token: 'fresh'})}} as never);
  const delays: number[] = [];
  t.mock.method(globalThis, 'setTimeout', ((_: () => void, delay: number) => { delays.push(delay); return 0; }) as never);
  const reply = {expires_at: Math.floor(Date.now() / 1000) + 420, expires_in: 300};
  internals(call).scheduleRenewal.call(call, internals(call).authorityDeadlineFrom.call(call, reply));
  assert.ok(delays[0] < 280_000, `renewal scheduled after ${delays[0]} ms`);
});
