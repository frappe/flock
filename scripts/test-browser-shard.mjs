#!/usr/bin/env node
// Duration-balanced Browser sharding. Playwright's `--shard=N/M` splits by file
// count, which leaves one shard with every multi-worker media spec. This script
// fixes a membership per shard, then runs only the assigned files in one process.
//
// Usage: node scripts/test-browser-shard.mjs 1/3 [extra playwright args...]
//        node scripts/test-browser-shard.mjs --print 1/3
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = resolve(root, 'tests/browser');

// Playwright re-sorts spec arguments, so dispatch is alphabetical and only
// membership matters. These placements keep adjacent heavy specs apart:
// seamless-renewal finishes last in Shard 2; camera-publish and decode-stall
// buffer audio-selection from group-join and guests-lobby in Shard 1;
// diagnostics buffers daily-features and group-calls-large in Shard 3, where
// group-calls-large also finishes before video-receive-health starts.
const plan = [
  ['video-health.spec.ts', 'health-snapshot.spec.ts', 'recovery-crash.spec.ts', 'lease-fanout.spec.ts', 'guests-lobby.spec.ts', 'audio-selection.spec.ts', 'inventory-faults.spec.ts', 'renewal.spec.ts', 'sharded-media.spec.ts', 'worker-failure.spec.ts', 'group-join.spec.ts', 'camera-publish.spec.ts', 'decode-stall.spec.ts', 'lifecycle.spec.ts', 'moderation.spec.ts'],
  ['seamless-renewal.spec.ts', 'readiness.spec.ts', 'health-signaling.spec.ts', 'audio-startup.spec.ts', 'media-health.spec.ts', 'media.spec.ts', 'playback-lifecycle.spec.ts', 'live-captions.spec.ts', 'authority-wire.spec.ts', 'group-calls.spec.ts', 'receive-health.spec.ts', 'inventory-race.spec.ts', 'frameworks.spec.ts', 'room-collaboration.spec.ts', 'platform-hooks.spec.ts', 'group-screen.spec.ts', 'roster.spec.ts', 'publication.spec.ts', 'layer-continuity.spec.ts'],
  ['group-calls-large.spec.ts', 'lost-join-reply.spec.ts', 'group-speaker.spec.ts', 'activation.spec.ts', 'permission-renewal.spec.ts', 'recovery-storm.spec.ts', 'authority-fault.spec.ts', 'receive-stats.spec.ts', 'central-local.spec.ts', 'low-fps-layers.spec.ts', 'group-mixed.spec.ts', 'simulcast-fallback.spec.ts', 'metering.spec.ts', 'daily-features.spec.ts', 'repair-authority.spec.ts', 'video-demand.spec.ts', 'recovery.spec.ts', 'small-session.spec.ts', 'video-receive-health.spec.ts', 'diagnostics.spec.ts'],
];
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
const shards = Array.from({length: total}, () => []);

if (total === 3) {
  const planned = new Set();
  for (const [offset, order] of plan.entries()) {
    for (const name of order) {
      if (!files.includes(name) || planned.has(name)) continue;
      planned.add(name);
      shards[offset].push(name);
    }
  }
  // A spec added after this calibration still runs: append it to the shard with
  // the fewest files so new files are always covered.
  for (const name of files) {
    if (!planned.has(name)) shards.reduce((a, b) => (b.length < a.length ? b : a)).push(name);
  }
} else {
  files.forEach((name, position) => shards[position % total].push(name));
}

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
