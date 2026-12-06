#!/usr/bin/env node
// Duration-balanced Browser sharding. Playwright's `--shard=N/M` splits by file
// count, which leaves one shard with every multi-worker media spec. This script
// greedily packs the heaviest specs first (LPT) using measured post-optimization
// durations, then runs only the assigned files in one Playwright process.
//
// Usage: node scripts/test-browser-shard.mjs 1/3 [extra playwright args...]
//        node scripts/test-browser-shard.mjs --print 1/3
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = resolve(root, 'tests/browser');

// Estimated seconds per spec after the multi-worker/wait optimizations, with
// three workers on the shard. New files default to 8s so they are always
// covered and never unbalance a shard silently.
const weights = {
  'activation.spec.ts': 3,
  'audio-selection.spec.ts': 15,
  'audio-startup.spec.ts': 6,
  'authority-fault.spec.ts': 2,
  'authority-wire.spec.ts': 22,
  'camera-publish.spec.ts': 3,
  'central-local.spec.ts': 1,
  'daily-features.spec.ts': 16,
  'decode-stall.spec.ts': 8,
  'diagnostics.spec.ts': 1,
  'frameworks.spec.ts': 4,
  'group-calls.spec.ts': 75,
  'group-join.spec.ts': 2,
  'group-mixed.spec.ts': 4,
  'group-screen.spec.ts': 3,
  'group-speaker.spec.ts': 3,
  'guests-lobby.spec.ts': 14,
  'health-signaling.spec.ts': 10,
  'health-snapshot.spec.ts': 3,
  'inventory-faults.spec.ts': 8,
  'inventory-race.spec.ts': 4,
  'layer-continuity.spec.ts': 5,
  'lease-fanout.spec.ts': 14,
  'lifecycle.spec.ts': 2,
  'live-captions.spec.ts': 22,
  'lost-join-reply.spec.ts': 5,
  'low-fps-layers.spec.ts': 1,
  'media-health.spec.ts': 10,
  'media.spec.ts': 6,
  'metering.spec.ts': 24,
  'moderation.spec.ts': 2,
  'permission-renewal.spec.ts': 4,
  'platform-hooks.spec.ts': 8,
  'playback-lifecycle.spec.ts': 2,
  'publication.spec.ts': 4,
  'readiness.spec.ts': 14,
  'receive-health.spec.ts': 8,
  'receive-stats.spec.ts': 4,
  'recovery-crash.spec.ts': 1,
  'recovery-storm.spec.ts': 3,
  'recovery.spec.ts': 10,
  'renewal.spec.ts': 8,
  'repair-authority.spec.ts': 20,
  'room-collaboration.spec.ts': 4,
  'roster.spec.ts': 3,
  'seamless-renewal.spec.ts': 55,
  'sharded-media.spec.ts': 8,
  'simulcast-fallback.spec.ts': 4,
  'small-session.spec.ts': 6,
  'video-demand.spec.ts': 14,
  'video-health.spec.ts': 65,
  'video-receive-health.spec.ts': 30,
  'worker-failure.spec.ts': 14,
};
const defaultWeight = 8;
// Keep these CPU-heavy files on different shards even if weights drift.
const spread = ['video-health.spec.ts', 'group-calls.spec.ts', 'seamless-renewal.spec.ts', 'video-receive-health.spec.ts', 'authority-wire.spec.ts'];

const argv = process.argv.slice(2);
const print = argv.includes('--print');
const shardArg = argv.find(arg => /^\d+\/\d+$/.test(arg));
if (!shardArg) {
  console.error('usage: node scripts/test-browser-shard.mjs <index>/<total> [--print] [playwright args...]');
  process.exit(2);
}
const [indexText, totalText] = shardArg.split('/');
const index = Number(indexText);
const total = Number(totalText);
if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total || total < 1) {
  console.error(`Invalid shard ${shardArg}`);
  process.exit(2);
}
const extra = argv.filter(arg => arg !== '--print' && arg !== shardArg);

const files = readdirSync(specDir).filter(name => name.endsWith('.spec.ts')).sort();
const weighted = files.map(name => ({name, weight: weights[name] ?? defaultWeight}));
const shards = Array.from({length: total}, () => ({files: [], weight: 0, spread: 0}));
const maxSpread = Math.ceil(spread.length / total);
const spreadSet = new Set(spread);

for (const file of [...weighted].sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))) {
  const eligible = spreadSet.has(file.name)
    ? shards.filter(shard => shard.spread < maxSpread)
    : shards;
  const candidates = eligible.length ? eligible : shards;
  const target = candidates.reduce((best, shard) =>
    shard.weight < best.weight || (shard.weight === best.weight && shards.indexOf(shard) < shards.indexOf(best))
      ? shard : best, candidates[0]);
  target.files.push(file.name);
  target.weight += file.weight;
  if (spreadSet.has(file.name)) target.spread++;
}

if (print) {
  for (const [offset, shard] of shards.entries()) {
    console.log(`Shard ${offset + 1}/${total}: weight=${shard.weight} estimated=${Math.ceil(shard.weight / 3)}s`);
    for (const name of shard.files) console.log(`  ${name} (${weights[name] ?? defaultWeight}s)`);
  }
  process.exit(0);
}

// Renewal continuity asserts a 300ms ingress/egress gap budget across multiple
// credential and authority renewals. Running it next to another media file on a
// shared runner starves the timers it is measuring, so give it a worker alone.
// Everything else still runs in the normal concurrent pool.
const solo = new Set(['seamless-renewal.spec.ts']);

const assigned = [...shards[index - 1].files].sort();
if (!assigned.length) {
  console.error(`Shard ${shardArg} has no assigned specs`);
  process.exit(2);
}

const stack = spawnSync('./scripts/check-stack.sh', {cwd: root, stdio: 'inherit'});
if (stack.status !== 0) process.exit(stack.status ?? 1);

function playwright(names, workers) {
  const args = ['playwright', 'test', ...(workers ? [`--workers=${workers}`] : []), ...names.map(name => `tests/browser/${name}`), ...extra];
  const result = spawnSync('yarn', args, {cwd: root, stdio: 'inherit'});
  if (result.error) {
    console.error(result.error);
    return 1;
  }
  return result.status ?? 1;
}

const soloFiles = assigned.filter(name => solo.has(name));
const pooledFiles = assigned.filter(name => !solo.has(name));
let status = 0;
if (soloFiles.length) status = playwright(soloFiles, 1);
if (status === 0 && pooledFiles.length) status = playwright(pooledFiles, 0);
process.exit(status);
