import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuthError } from '../packages/server/src/auth.js';
import { backendRoutes } from '../packages/server/src/backend-routes.js';
import { openStore } from '../packages/server/src/store.js';

test('/v1/health says whether Control answers, and asks it at most once in 5 seconds', async context => {
  let calls = 0, now = 1000;
  let answer: () => Promise<unknown> = async () => ({ status: 'ok' });
  context.mock.method(performance, 'now', () => now);
  const routes = backendRoutes({
    async call<T>(method: string) {
      assert.equal(method, 'health');
      calls++;
      // SAFETY: each answer is what Control's health method returns, or a deliberately broken one.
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
  answer = () => new Promise(done => { release = () => done({ status: 'ok' }); });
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
  assert.deepEqual(await Promise.all([read(), read(), read()]), [unavailable, unavailable, unavailable]);
  answer = async () => { throw new AuthError('invalid_fleet_credentials', 'refused'); };
  now += 5000;
  assert.deepEqual(await read(), unavailable);
  answer = async () => ({ status: 'ok' });
  assert.deepEqual(await read(), unavailable);
  now += 5000;
  assert.deepEqual(await read(), healthy);
  answer = async () => ({});
  now += 5000;
  assert.deepEqual(await read(), unavailable);
  assert.equal(calls, 5);
});

test('/v1/health gives up on a Control that hangs before Beacon does', { timeout: 14_000 }, async context => {
  const control = createServer(() => {});
  await new Promise<void>(ready => control.listen(0, '127.0.0.1', ready));
  const directory = mkdtempSync(join(tmpdir(), 'flock-control-health-'));
  const secret = join(directory, 'secret');
  writeFileSync(secret, 'secret');
  const settings = { CONTROL_URL: `http://127.0.0.1:${(control.address() as AddressInfo).port}`, CONTROL_TIMEOUT_MS: '9000', FLOCK_NODE_SECRET_FILE: secret };
  const before = Object.keys(settings).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  context.after(() => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(directory, { recursive: true });
  });
  const routes = backendRoutes(openStore());
  const server = createServer((req, res) => void routes(req, res));
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  context.after(() => { server.close(); control.close(); control.closeAllConnections(); });
  const started = performance.now();
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/health`);
  assert.equal(response.status, 503);
  assert.ok(performance.now() - started < 10_000);
});

test('operation and room lookups decode the IDs in their URLs', async context => {
  const calls: unknown[] = [];
  const routes = backendRoutes({
    async call<T>(method: string, body: unknown) {
      calls.push([method, body]);
      // SAFETY: the routes only serialize this answer.
      return {} as T;
    },
  });
  const server = createServer((req, res) => void routes(req, res));
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
  context.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await (await fetch(`${base}/v1/operations/${encodeURIComponent('room:a/b')}`)).text();
  await (await fetch(`${base}/v1/projects/p/rooms/${encodeURIComponent('team sync')}`)).text();
  assert.deepEqual(calls, [
    ['operation', {backend_authorization: undefined, operation_id: 'room:a/b'}],
    ['room', {backend_authorization: undefined, project: 'p', room: 'team sync'}],
  ]);
});

test('a grant names the signaling URL of the gateway unless Control placed the session', async context => {
  const answers = new Map([['token', 't']]);
  const store = {
    async call<T>() {
      // SAFETY: each result stands for what Control returns.
      return Object.fromEntries(answers) as T;
    },
  };
  const serve = async (signalingUrl?: string) => {
    const routes = backendRoutes(store, undefined, signalingUrl);
    const server = createServer((req, res) => void routes(req, res));
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready));
    context.after(() => server.close());
    return async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { method: 'POST', body: '{}' });
      return await response.json();
    };
  };
  const named = await serve('wss://flock.example.com/signal'), unnamed = await serve();
  assert.deepEqual(await named('/v1/grants'), { token: 't', signaling_url: 'wss://flock.example.com/signal' });
  assert.deepEqual(await named('/v1/sessions/ensure'), { token: 't' });
  assert.deepEqual(await unnamed('/v1/grants'), { token: 't' });
  answers.set('signaling_url', 'wss://media-1.example.com/signal');
  assert.deepEqual(await named('/v1/grants'), { token: 't', signaling_url: 'wss://media-1.example.com/signal' });
});
