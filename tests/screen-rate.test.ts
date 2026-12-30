import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { adaptScreenRate } from '../packages/core/src/screen-rate.js';

type Share = { moving: boolean; fits: (fps: number) => boolean };

function setup(t: TestContext, share: Share, reports: 'delay' | 'resent' | 'nothing' = 'delay') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = 0;
  const encodings: { maxFramerate?: number }[] = [{}];
  const sent = { packets: 0, delay: 0, resent: 0, frames: 0 };
  const state = {
    share,
    failWrites: 0,
    changes: [] as { at: number; fps?: number }[],
    producer: { closed: false, rtpSender: {
      getStats: async () => {
        const stat = { type: 'outbound-rtp', packetsSent: sent.packets, framesEncoded: Math.floor(sent.frames) };
        if (reports === 'nothing') return new Map([['out', stat]]);
        const resent = { ...stat, retransmittedPacketsSent: sent.resent };
        return new Map([['out', reports === 'delay' ? { ...resent, totalPacketSendDelay: sent.delay } : resent]]);
      },
      getParameters: () => ({ encodings: structuredClone(encodings) }),
      setParameters: async (parameters: { encodings: { maxFramerate?: number }[] }) => {
        if (state.failWrites-- > 0) throw new Error('busy');
        encodings.splice(0, encodings.length, ...parameters.encodings);
        state.changes.push({ at: time, fps: encodings[0]!.maxFramerate });
      },
    } },
    fps: () => encodings[0]!.maxFramerate ?? 30,
    async run(ms: number) {
      for (const end = time + ms; time < end;) {
        time += 50;
        if (state.share.moving) {
          sent.packets += 10;
          sent.frames += state.fps() / 20;
          if (!state.share.fits(state.fps())) {
            sent.delay += 10 * 0.2;
            sent.resent += 3;
          }
        }
        t.mock.timers.tick(50);
        await new Promise<void>(resolve => { setImmediate(resolve); });
      }
    },
    done: Promise.resolve(),
  };
  state.done = adaptScreenRate(state.producer as never, run => run(), () => time);
  return state;
}

test('a share that fits stays at 30 frames a second', async t => {
  const state = setup(t, { moving: true, fits: () => true });
  await state.run(60_000);
  assert.deepEqual(state.changes, []);
});

test('a share drops to 10 as soon as frames queue, and a still page does not bring it back', async t => {
  const state = setup(t, { moving: true, fits: fps => fps <= 10 });
  await state.run(1_000);
  assert.equal(state.fps(), 10);
  assert.ok(state.changes[0]!.at <= 750);
  state.share = { moving: false, fits: () => true };
  await state.run(60_000);
  assert.equal(state.changes.length, 1);
});

test('a share climbs back in steps once motion fits', async t => {
  const state = setup(t, { moving: true, fits: fps => fps <= 10 });
  await state.run(1_000);
  state.share = { moving: true, fits: () => true };
  await state.run(15_000);
  assert.deepEqual(state.changes.map(change => change.fps), [10, 15, 20, 30]);
});

test('a share settles one step below what fits and retries less and less often', async t => {
  const state = setup(t, { moving: true, fits: fps => fps <= 15 });
  await state.run(10_000);
  assert.equal(state.fps(), 15);
  await state.run(170_000);
  const failed = state.changes.filter(change => change.fps === 20).map(change => change.at);
  const gaps = failed.slice(1).map((at, index) => at - failed[index]!);
  assert.ok(failed.length >= 3 && failed.length <= 8, String(failed));
  assert.ok(gaps.every((gap, index) => index === 0 || gap > gaps[index - 1]!), String(gaps));
});

test('a browser that only reports resent packets starts at 30, drops when many are resent, and climbs back', async t => {
  const state = setup(t, { moving: true, fits: () => true }, 'resent');
  await state.run(5_000);
  assert.equal(state.changes.length, 0);
  state.share = { moving: true, fits: () => false };
  await state.run(1_000);
  assert.equal(state.fps(), 10);
  state.share = { moving: true, fits: () => true };
  await state.run(15_000);
  assert.deepEqual(state.changes.map(change => change.fps), [10, 15, 20, 30]);
});

test('a browser that reports neither shares at 10 and is left alone', async t => {
  const state = setup(t, { moving: true, fits: () => true }, 'nothing');
  await state.run(5_000);
  await state.done;
  assert.deepEqual(state.changes.map(change => change.fps), [10]);
});

test('a failed change is tried again, and closing the share stops the checks', async t => {
  const state = setup(t, { moving: true, fits: fps => fps <= 10 });
  state.failWrites = 1;
  await state.run(2_000);
  assert.equal(state.fps(), 10);
  state.producer.closed = true;
  await state.run(1_000);
  await state.done;
});
