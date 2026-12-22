import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AdmissionPacer} from '../packages/server/src/admission-pacer.js';

test('cross-room joins share a start budget and slow down under lag', async () => {
  let busy = false;
  const pacer = new AdmissionPacer(20, () => busy);
  const deadline = performance.now() + 1500;
  assert.ok(await pacer.enter(deadline));
  const first = performance.now();
  assert.equal(await pacer.enter(first + 10), false);
  const next = pacer.enter(deadline);
  const last = pacer.enter(deadline);
  assert.ok(await next);
  const second = performance.now();
  assert.ok(second - first >= 45);
  assert.ok(await last);
  assert.ok(performance.now() - second >= 45);
  busy = true;
  const before = performance.now();
  assert.ok(await pacer.enter(deadline));
  assert.ok(performance.now() - before >= 95);
});

test('closing the gateway releases queued joins and prevents new starts', async () => {
  const pacer = new AdmissionPacer(2, () => false);
  const deadline = performance.now() + 1500;
  await pacer.enter(deadline);
  const pending = pacer.enter(deadline);
  pacer.close();
  assert.equal(await pending, false);
  assert.equal(await pacer.enter(deadline), false);
});

test('a disconnected waiter cannot consume the last available slot', async () => {
  const pacer = new AdmissionPacer(5, () => false);
  const controller = new AbortController();
  const deadline = performance.now() + 350;
  await pacer.enter(deadline);
  const pending = pacer.enter(deadline, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
  assert.ok(await pacer.enter(deadline));
  assert.equal(pacer.delayed, 2);
  assert.equal(pacer.expired, 0);
});

test('disabled, invalid and overloaded rates', async () => {
  assert.throws(() => new AdmissionPacer(-1, () => false), RangeError);
  assert.ok(await new AdmissionPacer(0, () => true).enter(0));
  const pacer = new AdmissionPacer(5, () => true);
  await pacer.enter(performance.now()+500);
  assert.equal(await pacer.enter(performance.now()+300), false);
  assert.equal(pacer.expired, 1);
});
