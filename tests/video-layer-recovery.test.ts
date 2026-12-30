import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { Consumer, ConsumerLayers } from 'mediasoup/types';
import { needsLayerRecovery, VideoAllocation } from '../packages/server/src/video-layer-recovery.js';

class FakeClock {
  time = 0;
  timers = new Map<() => void, number>();

  now = () => this.time;
  schedule(delay: number, run: () => void) {
    this.timers.set(run, this.time + delay);
    return () => { this.timers.delete(run); };
  }

  async tick(ms: number) {
    this.time += ms;
    for (const [run, due] of this.timers) {
      if (due > this.time) continue;
      this.timers.delete(run);
      run();
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

class FakeTransport {
  id = 'receive';
  closed = false;
  observer = new EventEmitter();

  close() {
    this.closed = true;
    this.observer.emit('close');
  }
}

let nextId = 0;
class FakeConsumer extends EventEmitter {
  id = String(nextId++);
  observer = new EventEmitter();
  closed = false;
  paused = false;
  producerPaused = false;
  canForward = true;
  priority = 1;
  score = { producerScores: [10, 0, 0] };
  preferredLayers: ConsumerLayers = { spatialLayer: 0 };
  layerRequests: ConsumerLayers[] = [];

  async setPreferredLayers(layers: ConsumerLayers) {
    this.layerRequests.push(layers);
    this.preferredLayers = layers;
  }
  currentLayers?: ConsumerLayers = { spatialLayer: 0 };
  requests: number[] = [];

  constructor(readonly type = 'simulcast') { super(); }

  scoreChanged(...producerScores: number[]) {
    this.score = { producerScores };
    this.emit('score', this.score);
  }

  layersChanged(spatialLayer?: number) {
    this.currentLayers = spatialLayer === undefined ? undefined : { spatialLayer };
    this.emit('layerschange', this.currentLayers);
  }

  idled() {
    this.scoreChanged(0, 0, 0);
    this.layersChanged();
  }

  async setPriority(priority: number) {
    this.requests.push(priority);
    this.priority = priority;
  }

  close() {
    this.closed = true;
    this.observer.emit('close');
  }

  asConsumer(): Consumer { return this as never; }
}

function setup(clock = new FakeClock(), version = '3.34.1') {
  const transport = new FakeTransport();
  const allocation = VideoAllocation.create(transport as never, needsLayerRecovery(version), clock);
  function add(consumer = new FakeConsumer()) {
    allocation?.register(consumer.asConsumer(), () => consumer.canForward);
    allocation?.ready(consumer.asConsumer());
    return consumer;
  }
  function prefer(consumer: FakeConsumer, spatialLayer: number) {
    const previous = consumer.preferredLayers.spatialLayer;
    consumer.preferredLayers = { spatialLayer };
    allocation?.preferenceChanged(consumer.asConsumer(), previous);
  }
  return { clock, transport, allocation: allocation!, add, prefer };
}

test('the receive profile covers stable patches from 3.34.1 through 3.34.x', () => {
  for (const version of ['3.34.1', '3.34.17', '3.34.1+build.7']) assert.equal(needsLayerRecovery(version), true);
  for (const version of ['3.32.1', '3.33.0', '3.34.0', '3.40.0', '3.34.2-rc.1']) assert.equal(needsLayerRecovery(version), false);
});

test('1,000 transports coalesce recovering Consumers through one follow-up each', async () => {
  const clock = new FakeClock();
  const transports = Array.from({ length: 1000 }, () => {
    const { add } = setup(clock);
    return [add(), add(new FakeConsumer('svc'))];
  });
  const consumers = transports.flat();
  for (const consumer of consumers) consumer.scoreChanged(9, 0, 0);
  await clock.tick(5000);
  assert.equal(clock.timers.size, 0);
  assert.ok(consumers.every(c => c.requests.length === 0));
  for (const consumer of consumers) {
    consumer.priority = 255;
    consumer.idled();
    consumer.scoreChanged(5);
    consumer.scoreChanged(10);
  }
  assert.equal(clock.timers.size, 1000);
  await clock.tick(449);
  assert.ok(consumers.every(c => c.requests.length === 0));
  await clock.tick(1);
  for (const [first, second] of transports) {
    assert.deepEqual(first.requests, [254, 255]);
    assert.deepEqual(second.requests, []);
  }
  assert.equal(clock.timers.size, 1000);
  assert.ok(consumers.every(c => c.priority === 255));
  await clock.tick(999);
  assert.equal(consumers.flatMap(c => c.requests).length, 2000);
  await clock.tick(1);
  for (const [first, second] of transports) {
    assert.deepEqual(first.requests, [254, 255, 254, 255]);
    assert.deepEqual(second.requests, []);
  }
  assert.equal(clock.timers.size, 0);
  assert.ok(consumers.every(c => c.priority === 255));
  await clock.tick(5000);
  assert.equal(consumers.flatMap(c => c.requests).length, 4000);
});

test('a later event observes the cooldown after restoration', async () => {
  const { clock, add } = setup();
  const consumer = add(new FakeConsumer('svc'));
  consumer.idled();
  consumer.scoreChanged(10);
  await clock.tick(450);
  consumer.idled();
  consumer.scoreChanged(10);
  await clock.tick(999);
  assert.deepEqual(consumer.requests, [2, 1]);
  await clock.tick(1);
  assert.deepEqual(consumer.requests, [2, 1, 2, 1]);
  await clock.tick(1000);
  assert.deepEqual(consumer.requests, [2, 1, 2, 1, 2, 1]);
  assert.equal(clock.timers.size, 0);
});

test('resolved or ineligible idle edges do not dispatch their follow-up', async () => {
  const invalidations: [string, (consumer: FakeConsumer, transport: FakeTransport) => void][] = [
    ['layerschange', c => { c.layersChanged(0); c.layersChanged(); }],
    ['idle', c => c.idled()],
    ['Consumer close', c => c.close()],
    ['transport close', (_, transport) => transport.close()],
    ['policy', c => { c.canForward = false; }],
  ];

  for (const [reason, invalidate] of invalidations) {
    const { clock, add, transport } = setup();
    const consumer = add();
    consumer.idled();
    consumer.scoreChanged(10);
    await clock.tick(450);
    assert.equal(clock.timers.size, 1, reason);
    invalidate(consumer, transport);
    await clock.tick(1000);
    assert.deepEqual(consumer.requests, [2, 1], reason);
    assert.equal(clock.timers.size, 0, reason);
  }
});

test('a fresh idle edge during restoration keeps its own two attempts', async () => {
  const { clock, add } = setup();
  const consumer = add();
  const setPriority = consumer.setPriority.bind(consumer);
  consumer.setPriority = async priority => {
    await setPriority(priority);
    if (consumer.requests.length === 2) {
      consumer.idled();
      consumer.scoreChanged(10);
    }
  };

  consumer.idled();
  consumer.scoreChanged(10);
  await clock.tick(450);
  await clock.tick(1000);
  await clock.tick(1000);
  assert.deepEqual(consumer.requests, [2, 1, 2, 1, 2, 1]);
  assert.equal(clock.timers.size, 0);
});

test('coalesced idle candidates can follow up after the initial trigger recovers', async () => {
  const { clock, add } = setup();
  const first = add();
  const second = add();

  for (const consumer of [first, second]) {
    consumer.idled();
    consumer.scoreChanged(10);
  }
  await clock.tick(450);
  first.layersChanged(0);
  await clock.tick(1000);
  assert.deepEqual(first.requests, [2, 1]);
  assert.deepEqual(second.requests, [2, 1]);
  assert.equal(clock.timers.size, 0);
});

test('initial ingress and loss of a current layer alone create no candidate', async () => {
  const { clock, add } = setup();
  const consumer = new FakeConsumer();
  consumer.layersChanged();
  consumer.scoreChanged(0);
  add(consumer);
  consumer.scoreChanged(10);
  consumer.layersChanged(0);
  consumer.layersChanged();
  consumer.scoreChanged(9);
  assert.equal(clock.timers.size, 0);
});

test('preference increases await a new upper encoding and ignore layers below the current layer', async () => {
  const { clock, add, prefer } = setup();
  const consumer = add();
  prefer(consumer, 2);
  assert.equal(clock.timers.size, 0);
  consumer.scoreChanged(10, 0, 3);
  assert.equal(clock.timers.size, 1);
  await clock.tick(400);
  consumer.scoreChanged(10, 0, 8);
  await clock.tick(50);
  assert.deepEqual(consumer.requests, [2, 1]);

  consumer.layersChanged(2);
  prefer(consumer, 0);
  consumer.scoreChanged(10, 10, 10);
  prefer(consumer, 1);
  assert.equal(clock.timers.size, 0);
  await clock.tick(1000);
  assert.deepEqual(consumer.requests, [2, 1]);
});

test('readiness settles an already positive upper encoding under the initial preference', async () => {
  const { clock, add } = setup();
  const consumer = new FakeConsumer();
  consumer.preferredLayers = { spatialLayer: 2 };
  consumer.layersChanged();
  consumer.scoreChanged(10, 0, 10);
  add(consumer);

  assert.equal(clock.timers.size, 1);
  await clock.tick(449);
  assert.deepEqual(consumer.requests, []);
  await clock.tick(1);
  await clock.tick(1000);
  assert.deepEqual(consumer.requests, [2, 1]);
});

test('readiness waits for an upper score edge when only the base encoding is positive', async () => {
  const { clock, add } = setup();
  const consumer = new FakeConsumer();
  consumer.preferredLayers = { spatialLayer: 2 };
  consumer.layersChanged();
  add(consumer);

  assert.equal(clock.timers.size, 0);
  consumer.layersChanged(0);
  await clock.tick(67);
  consumer.scoreChanged(10, 0, 10);
  assert.equal(clock.timers.size, 1);
  await clock.tick(449);
  assert.deepEqual(consumer.requests, []);
  await clock.tick(1);
  assert.deepEqual(consumer.requests, [2, 1]);
});

test('1,000 Consumers ready together share one timer and transaction on their transport', async () => {
  const { clock, add } = setup();
  function join() {
    const consumer = new FakeConsumer();
    consumer.preferredLayers = { spatialLayer: 2 };
    consumer.layersChanged();
    consumer.scoreChanged(10, 10, 10);
    return add(consumer);
  }
  const consumers = Array.from({ length: 1000 }, join);
  assert.equal(clock.timers.size, 1);
  await clock.tick(450);
  assert.deepEqual(consumers.flatMap(c => c.requests), [2, 1]);
  assert.equal(clock.timers.size, 0);

  const later = join();
  await clock.tick(999);
  assert.deepEqual(later.requests, []);
  await clock.tick(1);
  assert.deepEqual(later.requests, [2, 1]);
  assert.equal(clock.timers.size, 0);
});

test('idle recovery can resolve before an independent pin candidate matures', async () => {
  const { clock, add, prefer } = setup();
  const consumer = add();
  prefer(consumer, 2);
  consumer.idled();
  consumer.scoreChanged(10, 0, 10);
  consumer.layersChanged(0);
  await clock.tick(450);
  assert.deepEqual(consumer.requests, [2, 1]);
});

test('dispatch rejects obsolete layer demand, closed or inactive paths, and stalled ingress', async () => {
  const clock = new FakeClock();
  const invalidate: ((consumer: FakeConsumer, fixture: ReturnType<typeof setup>) => void)[] = [
    c => c.close(),
    (_, f) => f.transport.close(),
    c => { c.paused = true; },
    c => { c.producerPaused = true; },
    c => { c.canForward = false; },
    c => c.layersChanged(2),
    c => c.scoreChanged(10, 0, 0),
    (c, f) => f.prefer(c, 0),
  ];

  const consumers = invalidate.map(change => {
    const fixture = setup(clock);
    const consumer = fixture.add();
    consumer.scoreChanged(10, 0, 10);
    fixture.prefer(consumer, 2);
    assert.ok(clock.timers.size > 0);
    change(consumer, fixture);
    return consumer;
  });
  await clock.tick(450);
  assert.equal(clock.timers.size, 0);
  assert.ok(consumers.every(c => c.requests.length === 0));
});

test('a failed mutation still restores priority and a failed restore disables that transport', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const { clock, add } = setup();
  const consumer = add();
  const setPriority = consumer.setPriority.bind(consumer);
  consumer.setPriority = async priority => {
    await setPriority(priority);
    throw new Error('Worker request failed');
  };
  consumer.idled();
  consumer.scoreChanged(10);
  await clock.tick(450);
  assert.deepEqual(consumer.requests, [2, 1]);
  assert.equal(warning.mock.calls.filter(call => String(call.arguments[0]).includes('restore')).length, 1);
  consumer.idled();
  consumer.scoreChanged(10);
  await clock.tick(2000);
  assert.deepEqual(consumer.requests, [2, 1]);
  assert.equal(clock.timers.size, 0);
});

test('3.31.0 registers no allocation timer or requests', async () => {
  const { clock, transport, add, prefer } = setup(new FakeClock(), '3.31.0');
  const consumer = add();
  assert.equal(transport.observer.listenerCount('close'), 0);
  assert.equal(consumer.listenerCount('score'), 0);
  consumer.idled();
  consumer.scoreChanged(10, 10);
  prefer(consumer, 1);
  assert.equal(clock.timers.size, 0);
  await clock.tick(5000);
  assert.deepEqual(consumer.requests, []);
});

test('a silent Firefox camera layer falls back once for all affected receivers and restores stable demand', async () => {
  const { clock, allocation } = setup();
  const packets = [0, 0, 0];
  let reads = 0;
  const producer = {
    type: 'simulcast',
    kind: 'video',
    closed: false,
    paused: false,
    appData: { source: 'camera' },
    observer: new EventEmitter(),
    rtpParameters: { encodings: [{ rid: 'low' }, { rid: 'mid' }, { rid: 'high' }] },
    async getStats() {
      reads++;
      return ['high', 'low', 'mid'].map((rid, i) => ({
        rid, packetCount: packets[[2, 0, 1][i]], packetsRepaired: 0, score: 10,
      }));
    },
  };
  const ingress = VideoAllocation.watchFirefoxCamera(producer as never, true, clock);
  const receivers = [2, 2, 0].map(layer => {
    const c = new FakeConsumer();
    c.layersChanged(layer);
    c.preferredLayers = { spatialLayer: layer, temporalLayer: 1 };
    c.scoreChanged(10, 10, 10);
    allocation.register(c.asConsumer(), () => c.canForward, ingress);
    allocation.ready(c.asConsumer());
    return c;
  });
  const [first, second, base] = receivers;
  async function feed(ticks: number, upper: boolean, middle = true) {
    for (let tick = 0; tick < ticks; tick++) {
      packets[0] += 10;
      if (middle) packets[1] += 10;
      if (upper) packets[2] += 10;
      await clock.tick(75);
    }
  }

  await feed(3, true);
  await feed(3, false);
  assert.deepEqual(first.layerRequests, [] as ConsumerLayers[]);
  await feed(1, false);
  assert.deepEqual(first.layerRequests, [{ spatialLayer: 1, temporalLayer: 1 }]);
  assert.equal(reads, 7);
  assert.deepEqual(second.layerRequests, first.layerRequests);
  assert.deepEqual(base.layerRequests, []);
  assert.deepEqual(first.requests, []);

  first.layersChanged(1);
  second.layersChanged(1);
  await feed(2, true);
  await feed(5, false);
  assert.equal(first.layerRequests.length, 1);

  await allocation.setPreference(second.asConsumer(), { spatialLayer: 0, temporalLayer: 0 });
  await allocation.setPreference(second.asConsumer(), { spatialLayer: 2, temporalLayer: 0 });
  assert.deepEqual(second.preferredLayers, { spatialLayer: 1, temporalLayer: 0 });
  await feed(8, true);
  assert.deepEqual(first.layerRequests.map(request => request.spatialLayer), [1, 2]);
  assert.deepEqual(second.layerRequests.map(request => request.spatialLayer), [1, 0, 1, 2]);
  assert.deepEqual(second.preferredLayers, { spatialLayer: 2, temporalLayer: 0 });
  assert.deepEqual(base.layerRequests, []);

  for (const c of receivers) c.close();
  assert.equal(clock.timers.size, 0);
});

test('cold svc consumers schedule an 80 ms startup reallocation on initial ingress or ready', async () => {
  const { clock, add } = setup();
  const cold = new FakeConsumer('svc');
  cold.layersChanged();
  cold.scoreChanged(0);
  add(cold);
  cold.scoreChanged(10);
  await clock.tick(79);
  assert.deepEqual(cold.requests, []);
  await clock.tick(1);
  assert.deepEqual(cold.requests, [2, 1]);
  cold.layersChanged(2);
  await clock.tick(1000);
  assert.deepEqual(cold.requests, [2, 1]);

  const warmSetup = setup();
  const warm = new FakeConsumer('svc');
  warm.layersChanged();
  warm.scoreChanged(10);
  warmSetup.add(warm);
  await warmSetup.clock.tick(80);
  assert.deepEqual(warm.requests, [2, 1]);
  warm.close();
  cold.close();
  assert.equal(clock.timers.size, 0);
  assert.equal(warmSetup.clock.timers.size, 0);
});

test('a simulcast camera watched again while every encoding was silent gets a startup reallocation', async () => {
  for (const whileAttaching of [true, false]) {
    const { clock, allocation } = setup();
    const consumer = new FakeConsumer();
    consumer.layersChanged();
    consumer.scoreChanged(0, 0, 0);
    allocation.register(consumer.asConsumer(), () => true);
    if (whileAttaching) consumer.scoreChanged(10, 0, 0);
    allocation.ready(consumer.asConsumer());
    if (!whileAttaching) consumer.scoreChanged(10, 0, 0);
    await clock.tick(79);
    assert.deepEqual(consumer.requests, []);
    await clock.tick(1);
    assert.deepEqual(consumer.requests, [2, 1]);
    consumer.layersChanged(0);
    await clock.tick(1000);
    assert.deepEqual(consumer.requests, [2, 1]);
    assert.equal(clock.timers.size, 0);
  }
});

test('a viewer who subscribes just before the scores of a stopped camera run out still gets the startup reallocation', async () => {
  for (const whileAttaching of [true, false]) {
    const { clock, allocation } = setup();
    const consumer = new FakeConsumer();
    consumer.layersChanged();
    allocation.register(consumer.asConsumer(), () => true);
    if (whileAttaching) consumer.scoreChanged(0, 0, 0);
    allocation.ready(consumer.asConsumer());
    if (!whileAttaching) consumer.scoreChanged(0, 0, 0);
    await clock.tick(1000);
    assert.deepEqual(consumer.requests, []);
    consumer.scoreChanged(10, 0, 0);
    await clock.tick(79);
    assert.deepEqual(consumer.requests, []);
    await clock.tick(1);
    assert.deepEqual(consumer.requests, [2, 1]);
    consumer.layersChanged(0);
    await clock.tick(1000);
    assert.equal(clock.timers.size, 0);
  }
});

test('a consumer that closed before it was registered leaves nothing behind', () => {
  const { allocation } = setup();
  const consumer = new FakeConsumer();
  consumer.close();
  allocation.register(consumer.asConsumer(), () => true);
  assert.equal(consumer.listenerCount('score'), 0);
});
