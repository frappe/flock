import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SignalingContinuity, opFingerprint} from '../packages/server/src/signaling-continuity.js';
import {TranscriptionCapture} from '../packages/server/src/transcription/capture.js';

test('SignalingContinuity binds opId to method+params fingerprint, deduplicates inflight and uses 512-entry LRU cache', () => {
  const sc = new SignalingContinuity();
  const fpA = opFingerprint('produce', {kind: 'audio', source: 'mic'});
  const fpAOrder = opFingerprint('produce', {source: 'mic', kind: 'audio'});
  const fpB = opFingerprint('produce', {kind: 'video', source: 'camera'});
  assert.equal(fpA, fpAOrder);
  assert.notEqual(fpA, fpB);

  const pending = Promise.resolve({id: 'p-1'});
  sc.setInflight('op-live', fpA, pending);
  assert.deepEqual(sc.getInflight('op-live', fpA), {hit: true, promise: pending});
  assert.deepEqual(sc.getInflight('op-live', fpB), {conflict: true});
  sc.clearInflight('op-live', pending);
  assert.equal(sc.getInflight('op-live', fpA), undefined);

  sc.setReply('op-1', fpA, {id: 'transport-1'});
  assert.deepEqual(sc.getReply('op-1', fpA), {hit: true, result: {id: 'transport-1'}});
  assert.deepEqual(sc.getReply('op-1', fpB), {conflict: true});
  for (let i = 0; i < 511; i++) sc.setReply('op-fill-' + i, opFingerprint('produce', {i}), {i});
  assert.deepEqual(sc.getReply('op-1', fpA), {hit: true, result: {id: 'transport-1'}});
  sc.setReply('op-extra-1', opFingerprint('produce', {extra: 1}), {extra: 1});
  assert.deepEqual(sc.getReply('op-1', fpA), {hit: true, result: {id: 'transport-1'}});
  assert.equal(sc.getReply('op-fill-0', opFingerprint('produce', {i: 0})), undefined);

  const fpProd = opFingerprint('produce', {kind: 'video', source: 'camera', tag: 'inv'});
  sc.setReply('op-prod-close', fpProd, {id: 'prod-closed-1'});
  assert.deepEqual(sc.getReply('op-prod-close', fpProd), {hit: true, result: {id: 'prod-closed-1'}});
  sc.invalidateResultId('produce', 'prod-closed-1');
  assert.equal(sc.getReply('op-prod-close', fpProd), undefined);

  const big = 'x'.repeat(200_000);
  sc.setReply('op-big-1', opFingerprint('consume', {n: 1}), {id: 'c1', blob: big});
  sc.setReply('op-big-2', opFingerprint('consume', {n: 2}), {id: 'c2', blob: big});
  sc.setReply('op-big-3', opFingerprint('consume', {n: 3}), {id: 'c3', blob: big});
  assert.ok(sc.cachedReplyBytes <= 512 * 1024, `Reply cache exceeded 512 KiB: ${sc.cachedReplyBytes}`);
  assert.equal(sc.getReply('op-big-1', opFingerprint('consume', {n: 1})), undefined);
  assert.ok(sc.getReply('op-big-3', opFingerprint('consume', {n: 3})));
});

test('TranscriptionCapture recovers a backpressure-paused track once pending flushes drain', async () => {
  const calls: string[] = [];
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>(r => { releaseFirst = r; });
  let pushPacket!: (opus: Buffer, at: number) => void;
  const capture = new TranscriptionCapture({
    call: async action => {
      calls.push(action);
      if (action === 'append' && calls.filter(c => c === 'append').length === 1) await firstBlocked;
      return {capture: 'cap-1', state: 'capturing', started_ms: Date.now(), max_ms: 60000, audio: 'opus'};
    },
    changed: () => {},
    names: () => ['Alice'],
    sources: () => [{
      id: 'mic-1',
      speaker: () => ({subject: 'alice', displayName: 'Alice'}),
      tap: async frame => {
        pushPacket = frame;
        return () => {};
      },
    }],
  });
  await capture.toggle(true, {role: 'host', title: 'Test'}, {video: false, transcription: true});
  const opus = Buffer.concat([Buffer.from([0x78]), Buffer.alloc(60, 1)]);
  let at = performance.now();
  const speak = () => { for (let i = 0; i < 500; i++, at += 20) pushPacket(opus, at); };
  speak();
  speak();
  speak();
  assert.ok(capture.pendingFlushes >= 2);
  releaseFirst();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(capture.pendingFlushes, 0);
  capture.reconcile();
  const appendsBefore = calls.filter(c => c === 'append').length;
  speak();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(calls.filter(c => c === 'append').length, appendsBefore + 1);
  await capture.stop('host_stop');
});

test('only a 1001 soon after leaving shortens the recovery grace', () => {
  const signaling = new SignalingContinuity();
  assert.equal(signaling.graceMs(1001), 75_000);
  signaling.leavingAt = performance.now();
  assert.deepEqual([1001, 1000, 1006].map(code => signaling.graceMs(code)), [5_000, 75_000, 75_000]);
  signaling.leavingAt -= 5_000;
  assert.equal(signaling.graceMs(1001), 75_000);
});
