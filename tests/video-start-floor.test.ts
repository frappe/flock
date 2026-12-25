import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { VideoStartFloor } from '../packages/server/src/video-start-floor.js';

function setup() {
  let time = 0;
  const timers = new Map<() => void, number>();
  const clock = {
    schedule(delay: number, run: () => void) {
      timers.set(run, time + delay);
      return () => { timers.delete(run); };
    },
  };
  const tick = (ms: number) => {
    const end = time + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1] - b[1])[0];
      if (!next || next[1] > end) break;
      time = next[1];
      timers.delete(next[0]);
      next[0]();
    }
    time = end;
  };
  const minimums: number[] = [];
  const transport = { id: 'receive', closed: false, observer: new EventEmitter(), async setMinOutgoingBitrate(bitrate: number) { minimums.push(bitrate); } };
  const floor = new VideoStartFloor(transport as never, clock);
  const watch = (type = 'svc') => {
    let paused = true;
    const consumer = Object.assign(new EventEmitter(), {
      id: crypto.randomUUID(), type, kind: 'video', observer: new EventEmitter(),
      currentLayers: undefined as { spatialLayer: number } | undefined,
    });
    floor.watch(consumer as never);
    const layers = (spatialLayer?: number) => {
      consumer.currentLayers = spatialLayer === undefined ? undefined : { spatialLayer };
      consumer.emit('layerschange', consumer.currentLayers);
    };
    return {
      layers,
      resume: () => { assert.ok(paused); paused = false; consumer.observer.emit('resume'); },
      pause: () => { assert.ok(!paused); paused = true; layers(); consumer.observer.emit('pause'); },
      close: () => consumer.observer.emit('close'),
    };
  };
  return { minimums, timers, tick, transport, watch };
}

test('the minimum holds from resume until video has flowed for one second', () => {
  const { minimums, timers, tick, watch } = setup();
  const [first, second] = [watch(), watch('simulcast')];
  assert.deepEqual(minimums, []);
  first.resume(); second.resume();
  assert.deepEqual(minimums, [200_000]);
  tick(5000);
  first.layers(0);
  tick(500);
  first.layers(2); second.layers(0);
  tick(499);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
  assert.equal(timers.size, 0);
});

test('the minimum is released after ten seconds when no video arrives, and is not retried', () => {
  const { minimums, timers, tick, watch } = setup();
  const [first, second] = [watch(), watch()];
  first.resume(); second.resume();
  tick(9999);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
  first.close();
  assert.deepEqual(minimums, [200_000, 0]);
  assert.equal(timers.size, 0);
});

test('a camera that starts late in the wait gets its own ten seconds', () => {
  const { minimums, tick, watch } = setup();
  watch().resume();
  tick(9000);
  watch().resume();
  tick(9999);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
});

test('video that stops before settling keeps the original deadline', () => {
  const { minimums, tick, watch } = setup();
  const camera = watch();
  camera.resume();
  tick(3000);
  camera.layers(0);
  tick(500);
  camera.layers();
  tick(6499);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
});

for (const stop of ['close', 'pause'] as const) {
  test(`a camera still waiting gets the minimum when the one flowing stops (${stop})`, () => {
    const { minimums, tick, watch } = setup();
    const [first, second] = [watch(), watch()];
    first.resume(); first.layers(2); tick(1000);
    second.resume();
    assert.deepEqual(minimums, [200_000, 0]);
    first[stop]();
    assert.deepEqual(minimums, [200_000, 0, 200_000]);
    second.layers(0); tick(1000);
    assert.deepEqual(minimums, [200_000, 0, 200_000, 0]);
  });

  test(`the minimum is released at once when no camera is left (${stop})`, () => {
    const { minimums, timers, watch } = setup();
    const camera = watch();
    camera.resume();
    camera[stop]();
    assert.deepEqual(minimums, [200_000, 0]);
    assert.equal(timers.size, 0);
    watch().resume();
    assert.deepEqual(minimums, [200_000, 0, 200_000]);
  });
}

test('a waiting camera told it has no layers still gets the minimum when the one flowing stops', () => {
  const { minimums, tick, watch } = setup();
  const [first, second] = [watch(), watch()];
  first.resume(); first.layers(2); tick(1000);
  second.resume(); second.layers();
  first.close();
  assert.deepEqual(minimums, [200_000, 0, 200_000]);
});

test('a camera left waiting while the first settles gets its own ten seconds', () => {
  const { minimums, tick, watch } = setup();
  const [first, second] = [watch(), watch()];
  first.resume(); tick(9200); first.layers(0); tick(300);
  second.resume(); first.close();
  tick(9999);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
});

test('video that starts just before the deadline still gets its full second', () => {
  const { minimums, tick, watch } = setup();
  const camera = watch();
  camera.resume(); tick(9500); camera.layers(0); tick(999);
  assert.deepEqual(minimums, [200_000]);
  tick(1);
  assert.deepEqual(minimums, [200_000, 0]);
});

for (const flowed of [false, true]) {
  test(`a camera that gave up earlier does not delay release (${flowed ? 'after' : 'before'} video)`, () => {
    const { minimums, timers, tick, watch } = setup();
    const [first, second] = [watch(), watch()];
    first.resume(); tick(10_000);
    second.resume();
    if (flowed) { second.layers(0); tick(500); }
    second.close();
    assert.deepEqual(minimums, [200_000, 0, 200_000, 0]);
    assert.equal(timers.size, 0);
  });
}

test('video already flowing on resume needs no minimum', () => {
  const { minimums, watch } = setup();
  const camera = watch();
  camera.layers(0); camera.resume();
  assert.deepEqual(minimums, []);
});

test('video the network later stops does not bring the minimum back', () => {
  const { minimums, tick, watch } = setup();
  const camera = watch();
  camera.resume(); camera.layers(2); tick(1000);
  camera.layers();
  tick(20_000);
  assert.deepEqual(minimums, [200_000, 0]);
});

test('streams without layers are ignored and closing the transport cancels the release', () => {
  const { minimums, timers, tick, transport, watch } = setup();
  watch('simple').resume();
  assert.deepEqual(minimums, []);
  watch().resume();
  transport.closed = true;
  transport.observer.emit('close');
  assert.equal(timers.size, 0);
  tick(20_000);
  assert.deepEqual(minimums, [200_000]);
});
