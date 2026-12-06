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
// shard, then reduced for the redundant waits removed from video-health,
// repair-authority, video-receive-health, authority-wire and metering. Every
// spec still runs the same assertions; only repeated observation windows were
// dropped. group-calls carries a few seconds of headroom because the
// multi-participant observation runs in bounded receiver batches. New files
// default to 8s so they are always covered and never unbalance a shard silently.
const weights = {
  'activation.spec.ts': 4,
  'audio-selection.spec.ts': 18,
  'audio-startup.spec.ts': 5,
  'authority-fault.spec.ts': 2,
  'authority-wire.spec.ts': 30,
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
  'metering.spec.ts': 24,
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
  'repair-authority.spec.ts': 20,
  'room-collaboration.spec.ts': 7,
  'roster.spec.ts': 2,
  'seamless-renewal.spec.ts': 28,
  'sharded-media.spec.ts': 12,
  'simulcast-fallback.spec.ts': 4,
  'small-session.spec.ts': 10,
  'video-demand.spec.ts': 17,
  'video-health.spec.ts': 88,
  'video-receive-health.spec.ts': 50,
  'worker-failure.spec.ts': 8,
};
const defaultWeight = 8;
const weightOf = name => weights[name] ?? defaultWeight;

// Explicit three-shard membership (run 47717315390 measured 123s suites on
// shards 1 and 3 and 135s on shard 2). Playwright re-sorts the spec arguments
// we hand `playwright test`, so membership is all this plan controls: execution
// follows alphabetical file order — the first file starts on worker 0, the
// second on worker 1, and each worker takes the next file as it frees up.
// `makespan()` replays exactly that order, so the seconds it prints are the
// timeline CI actually sees. Run 47717315390 ended shard 2 with
// seamless-renewal dispatched beside video-receive-health, which starved the
// three strict 300ms renewal windows (366ms) and stretched the suite to 135s.
// Body weights are 230/230/238 seconds and no shard keeps a second video suite
// adjacent to seamless-renewal's window.
//
// 1. video-health ('v') is the only video-heavy suite here, so it dispatches
//    near the end of the alphabetical order and shares that window with nothing
//    heavier than worker-failure. No ten-peer group suite runs in this shard, so
//    the 3s detector windows and the 9s transport-repair budget keep their CPU.
// 2. Shard 2 holds no video-* spec at all. seamless-renewal ('s') is last, so
//    its three strict renewal windows overlap only the authority/renewal tail —
//    readiness, receive-health, recovery-storm, repair-authority — never a
//    competitor decoding video.
// 3. group-calls-large ('g') dispatches at ~10s and is finished by ~55s, long
//    before video-receive-health ('v') starts at the very end, so the ten-peer
//    decode never competes with the receive-health video suite.
const plan = [
  [
    'video-health.spec.ts',
    'platform-hooks.spec.ts',
    'diagnostics.spec.ts',
    'group-screen.spec.ts',
    'health-snapshot.spec.ts',
    'simulcast-fallback.spec.ts',
    'lifecycle.spec.ts',
    'roster.spec.ts',
    'recovery-crash.spec.ts',
    'lease-fanout.spec.ts',
    'guests-lobby.spec.ts',
    'audio-selection.spec.ts',
    'inventory-faults.spec.ts',
    'media-health.spec.ts',
    'inventory-race.spec.ts',
    'worker-failure.spec.ts',
    'renewal.spec.ts',
  ],
  [
    'seamless-renewal.spec.ts',
    'readiness.spec.ts',
    'health-signaling.spec.ts',
    'media.spec.ts',
    'playback-lifecycle.spec.ts',
    'group-join.spec.ts',
    'live-captions.spec.ts',
    'authority-wire.spec.ts',
    'group-calls.spec.ts',
    'daily-features.spec.ts',
    'repair-authority.spec.ts',
    'decode-stall.spec.ts',
    'receive-health.spec.ts',
    'recovery-storm.spec.ts',
  ],
  [
    'group-calls-large.spec.ts',
    'lost-join-reply.spec.ts',
    'room-collaboration.spec.ts',
    'frameworks.spec.ts',
    'layer-continuity.spec.ts',
    'camera-publish.spec.ts',
    'audio-startup.spec.ts',
    'moderation.spec.ts',
    'group-speaker.spec.ts',
    'activation.spec.ts',
    'permission-renewal.spec.ts',
    'publication.spec.ts',
    'authority-fault.spec.ts',
    'receive-stats.spec.ts',
    'central-local.spec.ts',
    'low-fps-layers.spec.ts',
    'group-mixed.spec.ts',
    'metering.spec.ts',
    'video-demand.spec.ts',
    'recovery.spec.ts',
    'sharded-media.spec.ts',
    'small-session.spec.ts',
    'video-receive-health.spec.ts',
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

// Playwright re-sorts the spec arguments we pass to `playwright test`, so the
// dispatch order is always alphabetical, never the order of the plan arrays
// above. Each worker takes the next file as it frees up; replaying that
// assignment over the sorted list shows the real two-worker makespan instead of
// total weight / 2 (which hides the tail that one worker inherits).
function timeline(order) {
  const workers = Math.max(1, Number(process.env.PLAYWRIGHT_WORKERS || 2));
  const free = Array.from({length: workers}, () => 0);
  return [...order].sort().map(name => {
    const at = free.indexOf(Math.min(...free));
    const start = free[at];
    free[at] += weightOf(name);
    return {name, worker: at, start, end: free[at]};
  });
}

const makespan = order => Math.max(...timeline(order).map(row => row.end));

if (hasFrameworks) {
  process.exit(shards[index - 1].files.includes('frameworks.spec.ts') ? 0 : 1);
}

if (print) {
  for (const [offset, shard] of shards.entries()) {
    console.log(`Shard ${offset + 1}/${total}: weight=${shard.weight} alphabetical makespan=${makespan(shard.files)}s`);
    timeline(shard.files).forEach((row, position) =>
      console.log(`  ${position + 1}. w${row.worker} ${String(row.start).padStart(3)}→${String(row.end).padStart(3)}s ${row.name} (${weightOf(row.name)}s)`),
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
