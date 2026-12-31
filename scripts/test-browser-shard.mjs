#!/usr/bin/env node
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseShard, planShards} from './shard-plan.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = resolve(root, 'tests/browser');

const argv = process.argv.slice(2);
const print = argv.includes('--print');
const shardArg = argv.find(arg => /^\d+\/\d+$/.test(arg));
if (!shardArg) {
  console.error('usage: node scripts/test-browser-shard.mjs <index>/<total> [--print] [playwright args...]');
  process.exit(2);
}
const {index, total} = parseShard(shardArg);
const extra = argv.filter(arg => arg !== '--print' && arg !== shardArg);

const files = readdirSync(specDir).filter(name => name.endsWith('.spec.ts')).sort();
const shards = planShards('browser', files, total).map(shard => shard.files);

if (print) {
  const assigned = shards.flat();
  const duplicates = assigned.filter((name, position) => assigned.indexOf(name) !== position);
  const missing = files.filter(name => !assigned.includes(name));
  console.log(`Plan: ${assigned.length}/${files.length} specs assigned, ${duplicates.length} duplicates, ${missing.length} missing`);
  console.log(`Shard ${index}/${total} (${shards[index - 1].length} specs):`);
  for (const name of shards[index - 1]) console.log(`  ${name}`);
  process.exit(0);
}

const assigned = shards[index - 1];
if (!assigned.length) {
  console.error(`Shard ${shardArg} has no assigned specs`);
  process.exit(2);
}

const stack = spawnSync('./scripts/check-stack.sh', {cwd: root, stdio: 'inherit'});
if (stack.status !== 0) process.exit(stack.status ?? 1);

const result = spawnSync('yarn', ['playwright', 'test', ...assigned.map(name => `tests/browser/${name}`), ...extra], {
  cwd: root,
  stdio: 'inherit',
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
