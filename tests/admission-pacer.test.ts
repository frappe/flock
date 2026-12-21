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
