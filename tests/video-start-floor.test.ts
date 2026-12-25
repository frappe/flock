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
    time += ms;
    for (const [run, due] of timers) if (due <= time) { timers.delete(run); run(); }
  };
  const minimums: number[] = [];
  const transport = { id: 'receive', closed: false, observer: new EventEmitter(), async setMinOutgoingBitrate(bitrate: number) { minimums.push(bitrate); } };
  const floor = new VideoStartFloor(transport as never, clock);
  const watch = (type = 'svc') => {
    const consumer = Object.assign(new EventEmitter(), { id: crypto.randomUUID(), type, kind: 'video', observer: new EventEmitter() });
    floor.watch(consumer as never);
    return {
      resume: () => consumer.observer.emit('resume'),
      layers: (spatialLayer?: number) => consumer.emit('layerschange', spatialLayer === undefined ? undefined : { spatialLayer }),
      close: () => consumer.observer.emit('close'),
    };
  };
  return { minimums, timers, tick, transport, watch };
}

test('the minimum holds from resume until video has flowed for two seconds', () => {
  const { minimums, timers, tick, watch } = setup();
  const [first, second] = [watch(), watch('simulcast')];
  assert.deepEqual(minimums, []);
  first.resume(); second.resume();
  assert.deepEqual(minimums, [600_000]);
  tick(5000);
  first.layers(0);
  tick(1000);
  first.layers(2); second.layers(0);
  tick(999);
  assert.deepEqual(minimums, [600_000]);
  tick(1);
  assert.deepEqual(minimums, [600_000, 0]);
  assert.equal(timers.size, 0);
});

test('the minimum is released after ten seconds when no video arrives', () => {
  const { minimums, timers, tick, watch } = setup();
  watch().resume();
  tick(9999);
  assert.deepEqual(minimums, [600_000]);
  tick(1);
  assert.deepEqual(minimums, [600_000, 0]);
  assert.equal(timers.size, 0);
});

test('video that stops before settling keeps the original deadline', () => {
  const { minimums, tick, watch } = setup();
  const camera = watch();
  camera.resume();
  tick(3000);
  camera.layers(0);
  tick(1000);
  camera.layers();
  tick(5999);
  assert.deepEqual(minimums, [600_000]);
  tick(1);
  assert.deepEqual(minimums, [600_000, 0]);
});

test('a new camera needs no minimum while another one flows, but does once none do', () => {
  const { minimums, tick, watch } = setup();
  const first = watch();
  first.resume(); first.layers(2); tick(2000);
  const second = watch();
  second.resume();
  assert.deepEqual(minimums, [600_000, 0]);
  first.close();
  second.resume();
  assert.deepEqual(minimums, [600_000, 0, 600_000]);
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
  assert.deepEqual(minimums, [600_000]);
});
