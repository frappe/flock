import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {closeHttp,nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { openStore } from '../packages/server/src/store.js';
test('control API requires fleet protocol; bootstrap backend files are private', async () => {
  const store = openStore();
  assert.equal((await store.call<{protocol: number}>('health', {})).protocol, 1);
  const data = JSON.parse(readFileSync(fixture.directory+'/credentials.json', 'utf8'));
  for (const project of data.projects) {
    const file = `${fixture.directory}/backend-${project.id}.json`;
    assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),project);
    assert.equal(statSync(file).mode & 0o777,0o600);
    const response = await fetch(`${process.env.CONTROL_URL ?? 'http://127.0.0.1:8020'}/internal/v1/health`, {method:'POST',headers:{authorization:`Bearer ${project.secret}`,'x-flock-protocol':'1'}});
    assert.equal(response.status,403);
  }
});
test('two control requests cannot consume the same grant', async () => {
  const control = openStore();
  const credential = fixture.alpha;
  const issued = await control.call<{token: string}>('issue-grant', {
    backend_authorization: `Bearer ${credential.secret}`,
    request: {room: 'concurrent', subject: 'concurrent'},
  });
  const body = {token: issued.token, project: fixture.alpha.id, room: 'concurrent', protocol: 1};
  const outcomes = await Promise.allSettled([
    control.call('consume-grant', body), openStore().call('consume-grant', body),
  ]);
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
  const rejected = outcomes.find(x => x.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code, 'grant_replayed');
});
test('a recorder check survives one control failure, but an attach is never replayed', async t => {
  const calls: string[] = [];
  let failures = 1;
  const control = createServer((req, res) => {
    calls.push(String(req.url).split('/').at(-1)!);
    const failed = failures-- > 0;
    res.statusCode = failed ? 500 : 200;
    res.end(JSON.stringify(failed ? {code: 'control_unavailable'} : {remaining_ms: 3000}));
  });
  const original = process.env.CONTROL_URL;
  t.after(async () => {
    if (original === undefined) delete process.env.CONTROL_URL; else process.env.CONTROL_URL = original;
    await closeHttp(control);
  });
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve));
  process.env.CONTROL_URL = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const store = openStore();
  assert.deepEqual(await store.call('recording-verify', {}), {remaining_ms: 3000});
  assert.deepEqual(calls, ['recording-verify', 'recording-verify']);
  calls.length = 0;
  failures = 1;
  await assert.rejects(store.call('recording-attach', {}), {code: 'control_unavailable'});
  assert.deepEqual(calls, ['recording-attach']);
});
test('large bodies are compressed only while Control says it can read them', async t => {
  const seen: {encoding?: string; rows: number}[] = [];
  let readsGzip = false;
  const control = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      const raw = Buffer.concat(chunks), encoding = req.headers['content-encoding'];
      if (readsGzip) res.setHeader('accept-encoding', 'gzip');
      else if (encoding) { res.statusCode = 500; res.end('{"code":"control_unavailable"}'); return; }
      seen.push({encoding, rows: JSON.parse(String(encoding ? gunzipSync(raw) : raw)).rows.length});
      res.end('{}');
    });
  });
  const original = process.env.CONTROL_URL;
  t.after(async () => {
    if (original === undefined) delete process.env.CONTROL_URL; else process.env.CONTROL_URL = original;
    await closeHttp(control);
  });
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve));
  process.env.CONTROL_URL = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const store = openStore(), large = {rows: Array.from({length: 100}, () => 'usage checkpoint')};
  await store.call('usage-checkpoints', large);
  readsGzip = true;
  await store.call('usage-checkpoints', large);
  await store.call('usage-checkpoints', large);
  await store.call('recording-attach', large);
  await store.call('usage-checkpoints', {rows: []});
  readsGzip = false;
  await store.call('usage-checkpoints', large);
  assert.deepEqual(seen, [
    {encoding: undefined, rows: 100}, {encoding: undefined, rows: 100}, {encoding: 'gzip', rows: 100},
    {encoding: undefined, rows: 100}, {encoding: undefined, rows: 0}, {encoding: undefined, rows: 100},
  ]);
});
test('an answer without the gzip advertisement never repeats the request', async t => {
  const calls: string[] = [];
  let advertise = true, status = 200;
  const control = createServer((req, res) => {
    req.resume().on('end', () => {
      calls.push(String(req.url).split('/').at(-1)!);
      if (advertise) res.setHeader('accept-encoding', 'gzip');
      res.statusCode = status;
      res.end(status === 200 ? '{"done":true}' : '{"code":"control_unavailable"}');
    });
  });
  const original = process.env.CONTROL_URL;
  t.after(async () => {
    if (original === undefined) delete process.env.CONTROL_URL; else process.env.CONTROL_URL = original;
    await closeHttp(control);
  });
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve));
  process.env.CONTROL_URL = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  const store = openStore(), large = {rows: Array.from({length: 100}, () => 'usage checkpoint')};
  await store.call('health', {});
  calls.length = 0;
  advertise = false;
  assert.deepEqual(await store.call('usage-checkpoints', large), {done: true});
  assert.deepEqual(calls, ['usage-checkpoints']);
  advertise = true;
  await store.call('health', {});
  calls.length = 0;
  advertise = false;
  status = 502;
  await assert.rejects(store.call('transcription-append', large), {code: 'control_unavailable'});
  assert.deepEqual(calls, ['transcription-append']);
});
test('Control reads and answers in gzip', async () => {
  const store = openStore(), sessions = Array.from({length: 100}, (_, index) => ({project: fixture.alpha.id, room: `room-${index}`, session: `session-${index}`}));
  await store.call('health', {});
  assert.deepEqual(await store.call('pending', {sessions}), []);
});
test('a replaced node secret is picked up without a restart', async t => {
  const file = `${fixture.directory}/node-secret`, seen: string[] = [];
  let accepted = 'first';
  const control = createServer((req, res) => {
    const secret = String(req.headers.authorization).replace('Bearer ', '');
    seen.push(secret);
    res.statusCode = secret === accepted ? 200 : 403;
    res.end(JSON.stringify(secret === accepted ? {} : {code: 'invalid_node_credentials'}));
  });
  const original = process.env.CONTROL_URL;
  t.after(async () => {
    delete process.env.FLOCK_NODE_SECRET_FILE;
    if (original === undefined) delete process.env.CONTROL_URL; else process.env.CONTROL_URL = original;
    await closeHttp(control);
  });
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve));
  process.env.CONTROL_URL = `http://127.0.0.1:${(control.address() as AddressInfo).port}`;
  writeFileSync(file, 'first\n', {mode: 0o600});
  process.env.FLOCK_NODE_SECRET_FILE = file;
  const store = openStore();
  await store.call('admit', {});
  accepted = 'second';
  await assert.rejects(store.call('admit', {}), {code: 'invalid_node_credentials'});
  for (const replace of [() => writeFileSync(file, ''), () => rmSync(file)]) {
    replace();
    await assert.rejects(store.call('admit', {}), {code: 'invalid_node_credentials'});
  }
  writeFileSync(file, 'second\n');
  await store.call('admit', {});
  assert.deepEqual(seen, ['first', 'first', 'first', 'first', 'first', 'second']);
});
