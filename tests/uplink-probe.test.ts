import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Call } from '../packages/core/src/engine.js';
import { probeUplink } from '../packages/core/src/uplink-probe.js';

type Encoding = { active: boolean; maxBitrate: number };

type CallInternals = {
  generation: number;
  desired: Set<string>;
  publications: Map<string, unknown>;
  senderDemand: Map<string, { layer: number }>;
  senderRepairs: Map<unknown, { renewed: boolean }>;
  queueSenderChange: (run: () => Promise<void>) => Promise<void>;
  repairHealthSender: (action: string, source: string, producer: unknown, track: unknown, generation: number) => Promise<void>;
};

function setup(t: TestContext, options: { reason?: string; encodings?: Encoding[] } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reason = 'bandwidth' } = options;
  let encodings = options.encodings ?? [{ active: true, maxBitrate: 1_800_000 }];
  let time = 0;
  const state = {
    writes: [] as { at: number; bitrates: number[] }[],
    rejectWrites: 0,
    queued: undefined as Promise<void> | undefined,
    producer: { closed: false, paused: false, rtpSender: {
      getStats: async () => new Map([['out', { type: 'outbound-rtp', active: true, qualityLimitationReason: reason }]]),
      getParameters: () => ({ encodings: structuredClone(encodings) }),
      setParameters: async (parameters: { encodings: Encoding[] }) => {
        if (state.writes.length % 2 === 1 && state.rejectWrites-- > 0) throw new Error('busy');
        encodings = parameters.encodings;
        state.writes.push({ at: time, bitrates: encodings.map(encoding => encoding.maxBitrate) });
      },
    } },
    bitrates: () => encodings.map(encoding => encoding.maxBitrate),
    setActive: (index: number, active: boolean) => { encodings[index]!.active = active; },
    async run(ms: number) {
      for (const end = time + ms; time < end;) {
        time += 100;
        t.mock.timers.tick(100);
        await new Promise<void>(resolve => { setImmediate(resolve); });
      }
    },
    done: Promise.resolve(),
  };
  state.done = probeUplink(state.producer as never, async work => { await state.queued; await work(); }, () => time);
  return state;
}

test('a limited sender has its top bitrate dipped and restored, for twenty seconds at most', async t => {
  const state = setup(t);
  await state.run(1_500);
  assert.deepEqual(state.writes.map(write => write.bitrates[0]), [1_620_000, 1_800_000]);
  await state.run(30_000);
  await state.done;
  assert.ok(state.writes.at(-1)!.at <= 20_400);
  assert.deepEqual(state.bitrates(), [1_800_000]);
});

test('an unlimited sender is left alone', async t => {
  const state = setup(t, { reason: 'none' });
  await state.run(25_000);
  await state.done;
  assert.deepEqual(state.writes, []);
});

test('a rejected restore is retried before the next dip', async t => {
  const state = setup(t);
  state.rejectWrites = 3;
  await state.run(1_900);
  assert.deepEqual(state.writes.map(write => write.bitrates[0]), [1_620_000, 1_800_000]);
});

test('probing ends when the bitrate cannot be restored', async t => {
  const state = setup(t);
  state.rejectWrites = Infinity;
  await state.run(10_000);
  await state.done;
  assert.deepEqual(state.bitrates(), [1_620_000]);
});

test('the dipped layer is restored even when it was turned off meanwhile', async t => {
  const state = setup(t, { encodings: [{ active: true, maxBitrate: 150_000 }, { active: true, maxBitrate: 1_800_000 }] });
  await state.run(1_100);
  assert.deepEqual(state.bitrates(), [150_000, 1_620_000]);
  state.setActive(1, false);
  await state.run(400);
  assert.deepEqual(state.bitrates(), [150_000, 1_800_000]);
});

test('a camera muted while the dip waits its turn is left alone', async t => {
  const state = setup(t);
  let release = () => {};
  state.queued = new Promise<void>(resolve => { release = resolve; });
  await state.run(1_500);
  state.producer.paused = true;
  release();
  await state.run(500);
  assert.deepEqual(state.writes, []);
  state.producer.closed = true;
  await state.run(1_500);
  await state.done;
});

test('a camera closed during the dip frees the queue at once', async t => {
  const state = setup(t);
  state.rejectWrites = Infinity;
  await state.run(1_100);
  state.producer.closed = true;
  await state.run(300);
  state.rejectWrites = 0;
  await state.run(1_200);
  await state.done;
  assert.deepEqual(state.bitrates(), [1_620_000]);
});

test('a camera repaired during a dip waits for the restore before writing its layers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let encodings: Encoding[] = [{ active: true, maxBitrate: 150_000 }, { active: true, maxBitrate: 1_800_000 }];
  const writes: { bitrate: number; active: boolean }[] = [];
  const track = { stop() {} };
  const producer = {
    id: 'camera', kind: 'video', closed: false, paused: false, track, rtpParameters: { codecs: [], encodings: [{}, {}] },
    setMaxSpatialLayer: async (layer: number) => {
      const parameters = producer.rtpSender.getParameters();
      parameters.encodings.forEach((encoding, index) => { encoding.active = index <= layer; });
      await producer.rtpSender.setParameters(parameters);
    },
    replaceTrack: async () => { for (const repair of internals.senderRepairs.values()) repair.renewed = true; },
    rtpSender: {
      getStats: async () => new Map([['out', { type: 'outbound-rtp', active: true, qualityLimitationReason: 'bandwidth' }]]),
      getParameters: () => ({ encodings: structuredClone(encodings) }),
      setParameters: async (parameters: { encodings: Encoding[] }) => {
        encodings = parameters.encodings;
        writes.push({ bitrate: encodings[1]!.maxBitrate, active: encodings[1]!.active });
      },
    },
  };
  const internals: CallInternals = new Call() as never;
  internals.desired.add('camera');
  internals.publications.set('camera', producer);
  internals.senderDemand.set('camera', { layer: 0 });
  const tick = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      t.mock.timers.tick(100);
      await new Promise<void>(resolve => { setImmediate(resolve); });
    }
  };
  let time = 0;
  const probing = probeUplink(producer as never, run => internals.queueSenderChange(run), () => time);
  await tick(1_100);
  assert.deepEqual(writes, [{ bitrate: 1_620_000, active: true }]);
  const repairing = internals.repairHealthSender('replace_track', 'camera', producer, track, internals.generation);
  await tick(400);
  await repairing;
  assert.deepEqual(writes.slice(1), [{ bitrate: 1_800_000, active: true }, { bitrate: 1_800_000, active: false }]);
  time = 20_000;
  await tick(1_100);
  await probing;
});
