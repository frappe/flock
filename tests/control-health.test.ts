import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { AuthError } from '../packages/server/src/auth.js';
import { backendRoutes } from '../packages/server/src/backend-routes.js';

test('/v1/health says whether Control answers, and asks it at most once in 5 seconds', async context => {
  let calls = 0, now = 1000;
  let answer: () => Promise<unknown> = async () => ({ status: 'ok' });
  context.mock.method(performance, 'now', () => now);
  const routes = backendRoutes({
    async call<T>(method: string) {
      assert.equal(method, 'health');
      calls++;
      // SAFETY: the health route ignores the value.
      return await answer() as T;
    },
  });
  const server = createServer((req, res) => void routes(req, res));
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  context.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/health`;
  const read = async () => { const response = await fetch(url); return [response.status, await response.json(), response.headers.get('cache-control')]; };
  const healthy = [200, { status: 'ok' }, 'no-store'], unavailable = [503, { status: 'unavailable' }, 'no-store'];

  let release = () => {};
  answer = () => new Promise(done => { release = () => done({}); });
  const waiting = [read(), read(), read()];
  while (!calls) await new Promise(done => setImmediate(done));
  now += 60_000;
  const late = read();
  await new Promise(done => setTimeout(done, 50));
  release();
  assert.deepEqual(await Promise.all([...waiting, late]), [healthy, healthy, healthy, healthy]);
  assert.equal(calls, 1);

  answer = async () => { throw new AuthError('control_unavailable', 'connect ECONNREFUSED 10.0.0.5:8020'); };
  assert.deepEqual(await read(), healthy);
  now += 5000;
  assert.deepEqual(await read(), unavailable);
  answer = async () => { throw new AuthError('invalid_fleet_credentials', 'refused'); };
  now += 5000;
  assert.deepEqual(await read(), unavailable);
  answer = async () => ({});
  assert.deepEqual(await read(), unavailable);
  now += 5000;
  assert.deepEqual(await read(), healthy);
  assert.equal(calls, 4);
});
