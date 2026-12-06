#!/usr/bin/env node
// Duration-balanced Browser sharding. Playwright's `--shard=N/M` splits by file
// count, which leaves one shard with every multi-worker media spec. This script
// fixes a membership and worker order per shard using measured durations, then
// runs only the assigned files in one Playwright process.
//
// Usage: node scripts/test-browser-shard.mjs 1/3 [extra playwright args...]
//        node scripts/test-browser-shard.mjs --print 1/3
//        node scripts/test-browser-shard.mjs --has-frameworks 1/3
import {readdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const specDir = resolve(root, 'tests/browser');

// Measured test-body seconds from CI run 47714206549 with two workers per
// shard. group-calls carries a few seconds of headroom because the
// multi-participant observation runs in bounded receiver batches. New files
// default to 8s so they are always covered and never unbalance a shard silently.
const weights = {
  'activation.spec.ts': 4,
  'audio-selection.spec.ts': 18,
  'audio-startup.spec.ts': 5,
  'authority-fault.spec.ts': 2,
  'authority-wire.spec.ts': 32,
  'camera-publish.spec.ts': 5,
  'central-local.spec.ts': 1,
  'daily-features.spec.ts': 21,
  'decode-stall.spec.ts': 10,
  'diagnostics.spec.ts': 6,
  'frameworks.spec.ts': 6,
  'group-calls.spec.ts': 30,
  'group-calls-large.spec.ts': 45,
  'group-join.spec.ts': 7,
  'group-mixed.spec.ts': 1,
  'group-screen.spec.ts': 4,
  'group-speaker.spec.ts': 4,
  'guests-lobby.spec.ts': 20,
  'health-signaling.spec.ts': 3,
  'health-snapshot.spec.ts': 4,
  'inventory-faults.spec.ts': 16,
  'inventory-race.spec.ts': 10,
  'layer-continuity.spec.ts': 5,
  'lease-fanout.spec.ts': 22,
  'lifecycle.spec.ts': 4,
  'live-captions.spec.ts': 39,
  'lost-join-reply.spec.ts': 9,
  'low-fps-layers.spec.ts': 1,
  'media-health.spec.ts': 12,
  'media.spec.ts': 2,
  'metering.spec.ts': 26,
  'moderation.spec.ts': 5,
  'permission-renewal.spec.ts': 4,
  'platform-hooks.spec.ts': 7,
  'playback-lifecycle.spec.ts': 1,
  'publication.spec.ts': 3,
  'readiness.spec.ts': 27,
  'receive-health.spec.ts': 7,
  'receive-stats.spec.ts': 2,
  'recovery-crash.spec.ts': 1,
  'recovery-storm.spec.ts': 5,
  'recovery.spec.ts': 16,
  'renewal.spec.ts': 4,
  'repair-authority.spec.ts': 35,
  'room-collaboration.spec.ts': 7,
  'roster.spec.ts': 2,
  'seamless-renewal.spec.ts': 28,
  'sharded-media.spec.ts': 12,
  'simulcast-fallback.spec.ts': 4,
  'small-session.spec.ts': 10,
  'video-demand.spec.ts': 17,
  'video-health.spec.ts': 100,
  'video-receive-health.spec.ts': 56,
  'worker-failure.spec.ts': 8,
};
const defaultWeight = 8;
const weightOf = name => weights[name] ?? defaultWeight;

// Explicit three-shard membership and worker order (run 47714206549 measured
// 244/216/264 body seconds, rebalanced to ~247/247/241). Playwright hands files
// to workers in this order: the first file starts on worker 0, the second on
// worker 1, and each worker takes the next file as it frees up.
//
// 1. video-health leads worker 0; guests-lobby follows platform-hooks on
//    worker 1, then the remaining mixed specs pack the tail.
// 2. seamless-renewal leads worker 0. Worker 1 stays on signaling-only specs
//    (readiness, lost-join-reply, small replies) for ~41s, so the three strict
//    300ms renewal windows never share the CPU with group-calls or any other
//    media-heavy spec. inventory-faults and decode-stall fill the tail, well
//    after seamless-renewal finished. repair-authority runs against
//    authority-wire rather than a full call.
// 3. group-calls-large leads worker 0 behind the same kind of light chain
//    (room-collaboration, frameworks, layer-continuity, ...) for ~37s, so all
//    ten peers decode alone. video-receive-health, live-captions and
//    video-demand start only afterwards, and authority-wire runs in shard 2.
const plan = [
  [
    'video-health.spec.ts',
    'platform-hooks.spec.ts',
    'guests-lobby.spec.ts',
    'metering.spec.ts',
    'daily-features.spec.ts',
    'lease-fanout.spec.ts',
    'sharded-media.spec.ts',
    'small-session.spec.ts',
    'group-screen.spec.ts',
    'diagnostics.spec.ts',
    'permission-renewal.spec.ts',
    'health-signaling.spec.ts',
    'health-snapshot.spec.ts',
    'media.spec.ts',
    'receive-stats.spec.ts',
    'group-mixed.spec.ts',
    'recovery-crash.spec.ts',
    'roster.spec.ts',
  ],
  [
    'seamless-renewal.spec.ts',
    'readiness.spec.ts',
    'moderation.spec.ts',
    'receive-health.spec.ts',
    'lost-join-reply.spec.ts',
    'low-fps-layers.spec.ts',
    'central-local.spec.ts',
    'playback-lifecycle.spec.ts',
    'renewal.spec.ts',
    'repair-authority.spec.ts',
    'authority-wire.spec.ts',
    'group-calls.spec.ts',
    'video-demand.spec.ts',
    'group-join.spec.ts',
    'media-health.spec.ts',
    'recovery-storm.spec.ts',
    'inventory-faults.spec.ts',
    'decode-stall.spec.ts',
  ],
  [
    'group-calls-large.spec.ts',
    'room-collaboration.spec.ts',
    'frameworks.spec.ts',
    'layer-continuity.spec.ts',
    'group-speaker.spec.ts',
    'camera-publish.spec.ts',
    'lifecycle.spec.ts',
    'authority-fault.spec.ts',
    'activation.spec.ts',
    'audio-startup.spec.ts',
    'simulcast-fallback.spec.ts',
    'publication.spec.ts',
    'video-receive-health.spec.ts',
    'live-captions.spec.ts',
    'audio-selection.spec.ts',
    'recovery.spec.ts',
    'worker-failure.spec.ts',
    'inventory-race.spec.ts',
  ],
];

const argv = process.argv.slice(2);
const print = argv.includes('--print');
const hasFrameworks = argv.includes('--has-frameworks');
const shardArg = argv.find(arg => /^\d+\/\d+$/.test(arg));
if (!shardArg) {
  console.error('usage: node scripts/test-browser-shard.mjs <index>/<total> [--print] [--has-frameworks] [playwright args...]');
  process.exit(2);
}
const [indexText, totalText] = shardArg.split('/');
const index = Number(indexText);
const total = Number(totalText);
if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total || total < 1) {
  console.error(`Invalid shard ${shardArg}`);
  process.exit(2);
}
const extra = argv.filter(arg => arg !== '--print' && arg !== '--has-frameworks' && arg !== shardArg);

const files = readdirSync(specDir).filter(name => name.endsWith('.spec.ts')).sort();
const weighted = files.map(name => ({name, weight: weightOf(name)}));
const shards = Array.from({length: total}, () => ({files: [], weight: 0}));

if (total === 3) {
  const planned = new Set();
  for (const [offset, order] of plan.entries()) {
    for (const name of order) {
      if (!files.includes(name) || planned.has(name)) continue;
      planned.add(name);
      shards[offset].files.push(name);
      shards[offset].weight += weightOf(name);
    }
  }
  // A spec added after the plan was calibrated still runs, on the lightest
  // shard, and its weight keeps the printed balance honest.
  for (const file of [...weighted].sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))) {
    if (planned.has(file.name)) continue;
    const target = shards.reduce((best, shard) =>
      shard.weight < best.weight || (shard.weight === best.weight && shards.indexOf(shard) < shards.indexOf(best))
        ? shard : best, shards[0]);
    target.files.push(file.name);
    target.weight += file.weight;
  }
} else {
  // Fallback for other shard counts: greedy longest-processing-time packing.
  for (const file of [...weighted].sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))) {
    const target = shards.reduce((best, shard) =>
      shard.weight < best.weight || (shard.weight === best.weight && shards.indexOf(shard) < shards.indexOf(best))
        ? shard : best, shards[0]);
    target.files.push(file.name);
    target.weight += file.weight;
  }
}

// Playwright hands the next file to the first worker that frees up, so
// replaying that assignment shows the real two-worker makespan instead of
// total weight / 2 (the plan's leads deliberately leave worker 1 light).
function makespan(order) {
  const workers = Math.max(1, Number(process.env.PLAYWRIGHT_WORKERS || 2));
  const free = Array.from({length: workers}, () => 0);
  for (const name of order) {
    const at = free.indexOf(Math.min(...free));
    free[at] += weightOf(name);
  }
  return Math.max(...free);
}

if (hasFrameworks) {
  process.exit(shards[index - 1].files.includes('frameworks.spec.ts') ? 0 : 1);
}

if (print) {
  for (const [offset, shard] of shards.entries()) {
    console.log(`Shard ${offset + 1}/${total}: weight=${shard.weight} estimated=${makespan(shard.files)}s`);
    shard.files.forEach((name, order) =>
      console.log(`  ${order + 1}. ${name} (${weightOf(name)}s)`),
    );
  }
  process.exit(0);
}

const assigned = [...shards[index - 1].files];
if (!assigned.length) {
  console.error(`Shard ${shardArg} has no assigned specs`);
  process.exit(2);
}

const stack = spawnSync('./scripts/check-stack.sh', {cwd: root, stdio: 'inherit'});
if (stack.status !== 0) process.exit(stack.status ?? 1);

// One Playwright invocation per shard: seamless-renewal.spec.ts already runs
// its two tests serially inside its own file, so a separate solo process would
// only add a second webServer startup and serial tail.
// All three shards include specs that navigate to reactDemoOrigin/vueDemoOrigin
// (guests-lobby, group-calls, group-calls-large, daily-features, camera-publish,
// small-session, frameworks), so keep the example webServers enabled.
const result = spawnSync('yarn', ['playwright', 'test', ...assigned.map(name => `tests/browser/${name}`), ...extra], {
  cwd: root,
  stdio: 'inherit',
});
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
