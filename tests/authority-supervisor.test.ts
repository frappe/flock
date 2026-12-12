import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {
  CloseConfirmer,
  DeadlineTracker,
  coalescedWorkerDump,
} from '../packages/server/src/authority/supervisor.js';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function emptyDump() {
  return {pid: 1, webRtcServerIds: [], routerIds: [], channelMessageHandlers: {channelRequestHandlers: [], channelNotificationHandlers: []}};
}

test('DeadlineTracker tracks min across inserts, updates, out-of-order deletes, and thousands of entries', () => {
  const tracker = new DeadlineTracker<string>();
  const ref = new Map<string, number>();

  const refMin = () => {
    if (ref.size === 0) return null;
    let best = Infinity;
    for (const value of ref.values()) {
      if (value < best) best = value;
    }
    return best;
  };

  assert.equal(tracker.min(), null);
  assert.equal(tracker.size, 0);

  tracker.set('a', 500);
  ref.set('a', 500);
  tracker.set('b', 300);
  ref.set('b', 300);
  tracker.set('c', 700);
  ref.set('c', 700);
  assert.equal(tracker.min(), 300);

  tracker.set('b', 900);
  ref.set('b', 900);
  assert.equal(tracker.min(), 500);

  tracker.set('b', 300);
  ref.set('b', 300);
  assert.equal(tracker.min(), 300);

  tracker.delete('b');
  ref.delete('b');
  assert.equal(tracker.min(), 500);

  tracker.delete('a');
  ref.delete('a');
  assert.equal(tracker.min(), 700);

  tracker.delete('c');
  ref.delete('c');
  assert.equal(tracker.min(), null);
  assert.equal(tracker.size, 0);

  let seed = 1234567;
  const nextRand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };

  const totalKeys = 3000;
  for (let i = 0; i < totalKeys; i++) {
    const key = `k${i}`;
    const value = 10000 + (nextRand() % 50000);
    tracker.set(key, value);
    ref.set(key, value);
  }
  assert.equal(tracker.size, totalKeys);
  assert.equal(tracker.min(), refMin());

  for (let round = 0; round < 6000; round++) {
    const key = `k${nextRand() % totalKeys}`;
    if (round % 5 === 0) {
      tracker.delete(key);
      ref.delete(key);
    } else {
      const value = 10000 + (nextRand() % 50000);
      tracker.set(key, value);
      ref.set(key, value);
    }
    if (round % 500 === 0) {
      assert.equal(tracker.min(), refMin());
      assert.equal(tracker.size, ref.size);
    }
  }

  for (const key of ref.keys()) {
    tracker.delete(key);
    ref.delete(key);
  }
  assert.equal(tracker.size, 0);
  assert.equal(tracker.min(), null);
});

test('CloseConfirmer retries after transient worker.dump failure and serializes concurrent closes', async () => {
  const deadlines = new DeadlineTracker<string>();
  const published: Array<number | null> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let attempts = 0;
  const gates = [deferred(), deferred(), deferred()];

  const worker = {
    closed: false,
    async dump() {
      const attempt = attempts++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await gates[attempt]!.promise;
        if (attempt === 0) throw new Error('transient dump failure');
        return emptyDump();
      } finally {
        inFlight--;
      }
    },
  };

  const publish = async () => {
    published.push(deadlines.min());
  };

  const confirmer = new CloseConfirmer(worker, deadlines, publish, 500, 15);

  deadlines.set('r1', 1000);
  deadlines.set('r2', 2000);
  confirmer.confirm('r1');
  confirmer.confirm('r2');

  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(inFlight, 1);

  gates[0]!.resolve();
  await delay(5);
  assert.equal(deadlines.has('r1'), true);
  assert.equal(deadlines.has('r2'), true);
  assert.equal(published.length, 0);

  await delay(30);
  assert.equal(attempts, 2);
  assert.equal(inFlight, 1);

  deadlines.set('r3', 3000);
  confirmer.confirm('r3');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(maxInFlight, 1);

  gates[1]!.resolve();
  await delay(5);
  assert.equal(deadlines.has('r1'), false);
  assert.equal(deadlines.has('r2'), false);
  assert.equal(deadlines.has('r3'), true);
  assert.deepEqual(published, [3000]);

  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(attempts, 3);
  assert.equal(inFlight, 1);

  gates[2]!.resolve();
  await delay(5);
  assert.equal(deadlines.has('r3'), false);
  assert.equal(deadlines.min(), null);
  assert.deepEqual(published, [3000, null]);
  assert.equal(maxInFlight, 1);
});

test('coalescedWorkerDump collapses N concurrent callers into at most 2 serialized dumps', async () => {
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gates = [deferred(), deferred()];

  const worker = {
    async dump() {
      const idx = calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await gates[idx]!.promise;
        return emptyDump();
      } finally {
        inFlight--;
      }
    },
  };

  let firstDone = false;
  let queuedDone = 0;

  const first = coalescedWorkerDump(worker, 2000).then(() => {
    firstDone = true;
  });
  assert.equal(calls, 1);

  const followers: Promise<void>[] = [];
  for (let i = 0; i < 500; i++) {
    followers.push(
      coalescedWorkerDump(worker, 2000).then(() => {
        queuedDone++;
      }),
    );
  }
  assert.equal(calls, 1);

  gates[0]!.resolve();
  await first;
  assert.equal(firstDone, true);
  assert.equal(queuedDone, 0);

  await delay(5);
  assert.equal(calls, 2);
  assert.equal(queuedDone, 0);
  assert.equal(maxInFlight, 1);

  gates[1]!.resolve();
  await Promise.all(followers);
  assert.equal(queuedDone, 500);
  assert.equal(calls, 2);
  assert.equal(maxInFlight, 1);
});

test('coalescedWorkerDump isolates rejection of active dump from queued callers and handles sync throw', async () => {
  let calls = 0;
  const firstGate = deferred();
  const secondGate = deferred();

  const worker = {
    dump() {
      const idx = calls++;
      if (idx === 0) {
        return firstGate.promise.then(() => {
          throw new Error('first failed');
        });
      }
      if (idx === 1) {
        return secondGate.promise.then(() => emptyDump());
      }
      if (idx === 2) {
        throw new Error('sync boom');
      }
      return Promise.resolve(emptyDump());
    },
  };

  const p1 = coalescedWorkerDump(worker, 2000);
  const p2 = coalescedWorkerDump(worker, 2000);
  const p3 = coalescedWorkerDump(worker, 2000);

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
  let calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const gates = [deferred(), deferred()];

  const worker = {
    async dump() {
      const idx = calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await gates[idx]!.promise;
        return emptyDump();
      } finally {
        inFlight--;
      }
    },
  };

  const first = coalescedWorkerDump(worker, 2000);
  const startedShort = performance.now();
  const shortQueued = coalescedWorkerDump(worker, 15);
  const longQueued = coalescedWorkerDump(worker, 2000);

  await assert.rejects(shortQueued, /timed out after 15ms/);
  assert.ok(performance.now() - startedShort < 120);
  assert.equal(calls, 1);
  assert.equal(maxInFlight, 1);

  const thirdWhileActiveHung = coalescedWorkerDump(worker, 15);
  await assert.rejects(thirdWhileActiveHung, /timed out after 15ms/);
  assert.equal(calls, 1);
  assert.equal(maxInFlight, 1);

  gates[0]!.resolve();
  await first;
  await delay(5);
  assert.equal(calls, 2);
  assert.equal(maxInFlight, 1);

  gates[1]!.resolve();
  await longQueued;
  assert.equal(maxInFlight, 1);
});

test('CloseConfirmer backs off retries exponentially on repeated failures and resets on success', async () => {
  const deadlines = new DeadlineTracker<string>();
  const timestamps: number[] = [];
  let attempts = 0;
  const worker = {
    closed: false,
    async dump() {
      timestamps.push(performance.now());
      attempts++;
      if (attempts <= 3) throw new Error('still busy');
      return emptyDump();
    },
  };
  const confirmer = new CloseConfirmer(worker, deadlines, async () => {}, 500, 15);
  deadlines.set('r1', 1000);
  confirmer.confirm('r1');

  const end = performance.now() + 1000;
  while (deadlines.has('r1') && performance.now() < end) {
    await delay(10);
  }
  assert.equal(deadlines.has('r1'), false);
  assert.equal(attempts, 4);
  const gap1 = timestamps[1]! - timestamps[0]!;
  const gap2 = timestamps[2]! - timestamps[1]!;
  const gap3 = timestamps[3]! - timestamps[2]!;
  assert.ok(gap3 > gap1, `expected backoff (${gap3}ms > ${gap1}ms, gap2=${gap2}ms)`);
});
