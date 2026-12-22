import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { probeUplink } from '../packages/core/src/uplink-probe.js';

function sender(reason: string) {
  let maxBitrate = 1_800_000;
  const written: number[] = [];
  return {
    written,
    set: (bitrate: number) => { maxBitrate = bitrate; },
    getStats: async () => new Map([['out', { type: 'outbound-rtp', active: true, qualityLimitationReason: reason }]]),
    getParameters: () => ({ encodings: [{ active: true, maxBitrate }] }),
    setParameters: async (parameters: { encodings: { maxBitrate: number }[] }) => {
      maxBitrate = parameters.encodings[0]!.maxBitrate;
      written.push(maxBitrate);
    },
  };
}

async function run(rtpSender: ReturnType<typeof sender>, exclusive: (work: () => Promise<void>) => Promise<void>, t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const producer = { closed: false, paused: false, rtpSender };
  const done = probeUplink(producer as never, exclusive);
  for (let tick = 0; tick < 20; tick++) {
    t.mock.timers.tick(100);
    await new Promise<void>(resolve => { setImmediate(resolve); });
  }
  producer.closed = true;
  for (let tick = 0; tick < 20; tick++) {
    t.mock.timers.tick(100);
    await new Promise<void>(resolve => { setImmediate(resolve); });
  }
  await done;
}

test('a sender limited by bandwidth has its top bitrate dipped and restored', async t => {
  const limited = sender('bandwidth');
  await run(limited, work => work(), t);
  assert.deepEqual(limited.written.slice(0, 2), [1_620_000, 1_800_000]);
});

test('an unlimited sender is left alone', async t => {
  const free = sender('none');
  await run(free, work => work(), t);
  assert.deepEqual(free.written, []);
});
