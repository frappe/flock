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

// Measured test-body seconds from CI run 47705741610, with three workers on the
// shard. New files default to 8s so they are always covered and never unbalance
// a shard silently.
const weights = {
  'activation.spec.ts': 4,
  'audio-selection.spec.ts': 17,
  'audio-startup.spec.ts': 4,
  'authority-fault.spec.ts': 2,
  'authority-wire.spec.ts': 35,
  'camera-publish.spec.ts': 3,
  'central-local.spec.ts': 1,
  'daily-features.spec.ts': 17,
  'decode-stall.spec.ts': 11,
  'diagnostics.spec.ts': 6,
  'frameworks.spec.ts': 5,
  'group-calls.spec.ts': 48,
  'group-calls-large.spec.ts': 52,
  'group-join.spec.ts': 15,
  'group-mixed.spec.ts': 1,
  'group-screen.spec.ts': 7,
  'group-speaker.spec.ts': 4,
  'guests-lobby.spec.ts': 35,
  'health-signaling.spec.ts': 4,
  'health-snapshot.spec.ts': 3,
  'inventory-faults.spec.ts': 17,
  'inventory-race.spec.ts': 9,
  'layer-continuity.spec.ts': 5,
  'lease-fanout.spec.ts': 15,
  'lifecycle.spec.ts': 3,
  'live-captions.spec.ts': 36,
  'lost-join-reply.spec.ts': 12,
  'low-fps-layers.spec.ts': 1,
  'media-health.spec.ts': 11,
  'media.spec.ts': 3,
  'metering.spec.ts': 25,
  'moderation.spec.ts': 8,
  'permission-renewal.spec.ts': 5,
  'platform-hooks.spec.ts': 7,
  'playback-lifecycle.spec.ts': 1,
  'publication.spec.ts': 3,
  'readiness.spec.ts': 29,
  'receive-health.spec.ts': 6,
  'receive-stats.spec.ts': 2,
  'recovery-crash.spec.ts': 1,
  'recovery-storm.spec.ts': 8,
  'recovery.spec.ts': 15,
  'renewal.spec.ts': 7,
  'repair-authority.spec.ts': 24,
  'room-collaboration.spec.ts': 7,
  'roster.spec.ts': 2,
  'seamless-renewal.spec.ts': 31,
  'sharded-media.spec.ts': 12,
  'simulcast-fallback.spec.ts': 4,
  'small-session.spec.ts': 9,
  'video-demand.spec.ts': 17,
  'video-health.spec.ts': 116,
  'video-receive-health.spec.ts': 54,
  'worker-failure.spec.ts': 8,
};
const defaultWeight = 8;
// Keep these CPU-heavy files on different shards even if weights drift.
const spread = ['video-health.spec.ts', 'video-receive-health.spec.ts', 'group-calls-large.spec.ts', 'group-calls.spec.ts', 'live-captions.spec.ts', 'guests-lobby.spec.ts', 'authority-wire.spec.ts', 'seamless-renewal.spec.ts'];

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

const assigned = [...shards[index - 1].files].sort();
if (!assigned.length) {
  console.error(`Shard ${shardArg} has no assigned specs`);
  process.exit(2);
}

const stack = spawnSync('./scripts/check-stack.sh', {cwd: root, stdio: 'inherit'});
if (stack.status !== 0) process.exit(stack.status ?? 1);

// One Playwright invocation per shard: seamless-renewal.spec.ts already runs
// its two tests serially inside its own file, so a separate solo process would
// only add a second webServer startup and serial tail.
const result = spawnSync('yarn', ['playwright', 'test', ...assigned.map(name => `tests/browser/${name}`), ...extra], {cwd: root, stdio: 'inherit'});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
