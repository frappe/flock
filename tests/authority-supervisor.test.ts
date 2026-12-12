import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {CloseConfirmer, DeadlineTracker, coalescedWorkerDump} from '../packages/server/src/authority/supervisor.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return {promise, resolve};
}

const emptyDump = () => ({pid: 1, webRtcServerIds: [], routerIds: [], channelMessageHandlers: {channelRequestHandlers: [], channelNotificationHandlers: []}});
const nextImmediate = () => new Promise<void>(resolve => setImmediate(resolve));

function gatedWorker(gates: ReturnType<typeof deferred>[], failAttempts = new Set<number>()) {
  const stats = {calls: 0, inFlight: 0, maxInFlight: 0};
  const worker = {
    closed: false,
    async dump() {
      const attempt = stats.calls++;
      stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
      try {
        await gates[attempt]!.promise;
        if (failAttempts.has(attempt)) throw new Error(`dump failure #${attempt}`);
        return emptyDump();
      } finally { stats.inFlight--; }
    },
  };
  return {worker, stats};
}

test('DeadlineTracker tracks min across inserts, updates, out-of-order deletes, and thousands of entries', () => {
  const tracker = new DeadlineTracker<string>();
  const ref = new Map<string, number>();
  const refMin = () => (ref.size ? Math.min(...ref.values()) : null);
  const put = (k: string, v: number) => { tracker.set(k, v); ref.set(k, v); };
  const del = (k: string) => { tracker.delete(k); ref.delete(k); };

  assert.equal(tracker.min(), null);
  assert.equal(tracker.size, 0);
  put('a', 500); put('b', 300); put('c', 700);
  assert.equal(tracker.min(), 300);
  put('b', 900); assert.equal(tracker.min(), 500);
  put('b', 300); assert.equal(tracker.min(), 300);
  del('b'); assert.equal(tracker.min(), 500);
  del('a'); assert.equal(tracker.min(), 700);
  del('c'); assert.equal(tracker.min(), null); assert.equal(tracker.size, 0);

  let seed = 1234567;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  const totalKeys = 3000;
  for (let i = 0; i < totalKeys; i++) put(`k${i}`, 10000 + (rand() % 50000));
  assert.deepEqual([tracker.size, tracker.min()], [totalKeys, refMin()]);

  for (let round = 0; round < 6000; round++) {
    const key = `k${rand() % totalKeys}`;
    if (round % 5 === 0) del(key); else put(key, 10000 + (rand() % 50000));
    if (round % 500 === 0) assert.deepEqual([tracker.min(), tracker.size], [refMin(), ref.size]);
  }
  for (const key of ref.keys()) del(key);
  assert.deepEqual([tracker.size, tracker.min()], [0, null]);
});

test('CloseConfirmer retries after transient worker.dump failure and serializes concurrent closes', async () => {
  const deadlines = new DeadlineTracker<string>();
  const published: Array<number | null> = [];
  const gates = [deferred(), deferred(), deferred()];
  const {worker, stats} = gatedWorker(gates, new Set([0]));
  const confirmer = new CloseConfirmer(worker, deadlines, async () => { published.push(deadlines.min()); }, 500, 15);

  deadlines.set('r1', 1000); deadlines.set('r2', 2000);
  confirmer.confirm('r1'); confirmer.confirm('r2');
  await nextImmediate();
  assert.deepEqual([stats.calls, stats.inFlight], [1, 1]);

  gates[0]!.resolve(); await delay(5);
  assert.deepEqual([deadlines.has('r1'), deadlines.has('r2'), published.length], [true, true, 0]);

  await delay(30);
  assert.deepEqual([stats.calls, stats.inFlight], [2, 1]);

  deadlines.set('r3', 3000); confirmer.confirm('r3');
  await nextImmediate();
  assert.deepEqual([stats.calls, stats.maxInFlight], [2, 1]);

  gates[1]!.resolve(); await delay(5);
  assert.deepEqual([deadlines.has('r1'), deadlines.has('r2'), deadlines.has('r3'), published], [false, false, true, [3000]]);

  await nextImmediate();
  assert.deepEqual([stats.calls, stats.inFlight], [3, 1]);

  gates[2]!.resolve(); await delay(5);
  assert.deepEqual([deadlines.has('r3'), deadlines.min(), published, stats.maxInFlight], [false, null, [3000, null], 1]);
});

test('coalescedWorkerDump collapses N concurrent callers into at most 2 serialized dumps', async () => {
  const gates = [deferred(), deferred()];
  const {worker, stats} = gatedWorker(gates);
  let firstDone = false, queuedDone = 0;

  const first = coalescedWorkerDump(worker, 2000).then(() => { firstDone = true; });
  const followers = Array.from({length: 500}, () => coalescedWorkerDump(worker, 2000).then(() => { queuedDone++; }));
  assert.equal(stats.calls, 1);

  gates[0]!.resolve(); await first;
  assert.deepEqual([firstDone, queuedDone], [true, 0]);

  await delay(5);
  assert.deepEqual([stats.calls, queuedDone, stats.maxInFlight], [2, 0, 1]);

  gates[1]!.resolve(); await Promise.all(followers);
  assert.deepEqual([queuedDone, stats.calls, stats.maxInFlight], [500, 2, 1]);
});

test('coalescedWorkerDump isolates rejection of active dump from queued callers and handles sync throw', async () => {
  let calls = 0;
  const firstGate = deferred(), secondGate = deferred();
  const worker = {
    dump() {
      const idx = calls++;
      if (idx === 0) return firstGate.promise.then(() => { throw new Error('first failed'); });
      if (idx === 1) return secondGate.promise.then(emptyDump);
      if (idx === 2) throw new Error('sync boom');
      return Promise.resolve(emptyDump());
    },
  };

  const [p1, p2, p3] = [coalescedWorkerDump(worker, 2000), coalescedWorkerDump(worker, 2000), coalescedWorkerDump(worker, 2000)];
  firstGate.resolve();
  await assert.rejects(p1, /first failed/);

  await delay(5);
  assert.equal(calls, 2);
  secondGate.resolve();
  await Promise.all([p2, p3]);

  await assert.rejects(coalescedWorkerDump(worker, 2000), /sync boom/);
  await coalescedWorkerDump(worker, 2000);
  assert.equal(calls, 4);
});

test('coalescedWorkerDump enforces independent caller deadlines while preserving native serialization', async () => {
  const gates = [deferred(), deferred()];
  const {worker, stats} = gatedWorker(gates);

  const first = coalescedWorkerDump(worker, 2000);
  const startedShort = performance.now();
  const shortQueued = coalescedWorkerDump(worker, 15);
  const longQueued = coalescedWorkerDump(worker, 2000);

  await assert.rejects(shortQueued, /timed out after 15ms/);
  assert.ok(performance.now() - startedShort < 120);
  assert.deepEqual([stats.calls, stats.maxInFlight], [1, 1]);

  await assert.rejects(coalescedWorkerDump(worker, 15), /timed out after 15ms/);
  assert.deepEqual([stats.calls, stats.maxInFlight], [1, 1]);

  gates[0]!.resolve(); await first; await delay(5);
  assert.deepEqual([stats.calls, stats.maxInFlight], [2, 1]);

  gates[1]!.resolve(); await longQueued;
  assert.equal(stats.maxInFlight, 1);
});

test('CloseConfirmer backs off retries exponentially on repeated failures and resets on success', async () => {
  const deadlines = new DeadlineTracker<string>();
  const timestamps: number[] = [];
  let attempts = 0;
  const worker = {
    closed: false,
    async dump() {
      timestamps.push(performance.now());
      if (++attempts <= 3) throw new Error('still busy');
      return emptyDump();
    },
  };
  const confirmer = new CloseConfirmer(worker, deadlines, async () => {}, 500, 15);
  deadlines.set('r1', 1000);
  confirmer.confirm('r1');

  const end = performance.now() + 1000;
  while (deadlines.has('r1') && performance.now() < end) await delay(10);
  assert.deepEqual([deadlines.has('r1'), attempts], [false, 4]);
  const gap1 = timestamps[1]! - timestamps[0]!, gap3 = timestamps[3]! - timestamps[2]!;
  assert.ok(gap3 > gap1, `expected backoff (${gap3}ms > ${gap1}ms)`);
});
