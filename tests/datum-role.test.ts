import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import test from 'node:test';

test('the Datum agent keeps only metrics that the gateway has', () => {
  const role = readFileSync('deploy/datum-role.yaml', 'utf8');
  const kept = [...(/kept = \[(.*?)\]/s.exec(role)?.[1] ?? '').matchAll(/"(\w+)"/g)].map(match => match[1]);
  const gateway = globSync('packages/server/src/**/*.ts').map(file => readFileSync(file, 'utf8')).join('\n');
  assert.ok(kept.length > 10);
  assert.deepEqual(kept.filter(name => !new RegExp(`['\`]${name}[' {]`).test(gateway)), []);
});
