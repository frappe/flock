import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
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
