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

// Measured test-body seconds from warm-cache run 47726236620 (all 7 CI jobs
// green). Every value is the sum of that file's Playwright test durations in
// that run; opt-in process-fault specs that were skipped weigh 0. New files
// default to 8s so they are always covered and never unbalance a shard
// silently.
const weights = {
  'activation.spec.ts': 2.6,
  'audio-selection.spec.ts': 14.2,
  'audio-startup.spec.ts': 3.2,
  'authority-fault.spec.ts': 0,
  'authority-wire.spec.ts': 30.5,
  'camera-publish.spec.ts': 3.5,
  'central-local.spec.ts': 0,
  'daily-features.spec.ts': 18.9,
  'decode-stall.spec.ts': 9.9,
  'diagnostics.spec.ts': 6.1,
  'frameworks.spec.ts': 4.7,
  'group-calls.spec.ts': 28.9,
  'group-calls-large.spec.ts': 31.1,
  'group-join.spec.ts': 9.2,
  'group-mixed.spec.ts': 0,
  'group-screen.spec.ts': 3.9,
  'group-speaker.spec.ts': 3.7,
  'guests-lobby.spec.ts': 25.2,
  'health-signaling.spec.ts': 2.9,
  'health-snapshot.spec.ts': 3.0,
  'inventory-faults.spec.ts': 17.5,
  'inventory-race.spec.ts': 7.5,
  'layer-continuity.spec.ts': 5.5,
  'lease-fanout.spec.ts': 16.0,
  'lifecycle.spec.ts': 3.0,
  'live-captions.spec.ts': 23.3,
  'lost-join-reply.spec.ts': 9.6,
  'low-fps-layers.spec.ts': 0,
  'media-health.spec.ts': 10.9,
  'media.spec.ts': 2.2,
  'metering.spec.ts': 23.4,
  'moderation.spec.ts': 6.2,
  'permission-renewal.spec.ts': 3.9,
  'platform-hooks.spec.ts': 5.9,
  'playback-lifecycle.spec.ts': 0.1,
  'publication.spec.ts': 2.8,
  'readiness.spec.ts': 11.2,
  'receive-health.spec.ts': 6.0,
  'receive-stats.spec.ts': 2.1,
  'recovery-crash.spec.ts': 0,
  'recovery-storm.spec.ts': 5.0,
  'recovery.spec.ts': 13.3,
  'renewal.spec.ts': 4.2,
  'repair-authority.spec.ts': 23.5,
  'room-collaboration.spec.ts': 6.7,
  'roster.spec.ts': 1.2,
  'seamless-renewal.spec.ts': 32.8,
  'sharded-media.spec.ts': 12.7,
  'simulcast-fallback.spec.ts': 3.6,
  'small-session.spec.ts': 9.5,
  'video-demand.spec.ts': 16.0,
  'video-health.spec.ts': 100.5,
  'video-receive-health.spec.ts': 49.9,
  'worker-failure.spec.ts': 6.4,
};
// Tests per file for the parallel-mode specs that dominate the tail. Playwright
// hands each test to the next free worker, so video-health, video-receive-health,
// sharded-media, daily-features, metering and repair-authority finish in roughly
// weight/workers instead of occupying one worker for the whole weight. The
// printed "parallel-file makespan" uses this map; the alphabetical timeline keeps
// files atomic so both views are visible.
const parallelTests = {
  'daily-features.spec.ts': 4,
  'metering.spec.ts': 2,
  'repair-authority.spec.ts': 2,
  'sharded-media.spec.ts': 4,
  'video-health.spec.ts': 8,
  'video-receive-health.spec.ts': 5,
};
const defaultWeight = 8;
const weightOf = name => weights[name] ?? defaultWeight;

// Explicit three-shard membership. Playwright re-sorts the spec arguments we
// hand `playwright test`, so membership is all this plan controls: execution
// follows alphabetical file order — the first file starts on worker 0, the
// second on worker 1, and each worker takes the next file as it frees up.
// `makespan()` replays exactly that order, so the seconds it prints are the
// timeline CI actually sees. Warm-cache run 47726236620 measured 643.9s of
// test bodies; this plan redistributes them to 220.9/200.8/222.2 body seconds
// with parallel-file makespans of ~113.6/116.2/113.3s — every shard stays
// strictly below the 180s budget, and every spec runs exactly once.
//
// Two membership choices exist only to keep alphabetically adjacent heavy
// specs apart, never for weight:
//   - camera-publish ('c') buffers audio-selection ('a') in shard 1: it sorts
//     between audio-selection and guests-lobby, so guests-lobby dispatches one
//     worker slot later instead of starting while audio-selection's 1s speaker
//     switch runs. It was briefly in shard 3 and moved back here.
//   - diagnostics ('d') buffers daily-features ('d', 10-peer room) in shard 3:
//     it sorts between daily-features and group-calls-large, so the second
//     ten-peer room dispatches later instead of contending from the start. It
//     moved back here from shard 2.
//
// 1. video-health ('v') is the only video-heavy suite here. Its eight tests are
//    parallel, so both workers share the tail instead of one worker blocking for
//    100.5s; the other files are light enough to keep the body near 220.9s. No
//    ten-peer group suite runs in this shard, so the 3s
//    detector windows and the 9s transport-repair budget keep their CPU.
//    sharded-media lives here, not in shard 2: its four multi-worker mediasoup
//    tests must never start while seamless-renewal's seven workers are holding
//    the strict 300ms gap budget. group-join also keeps this shard's early slot
//    after media-health moved to shard 2; camera-publish sits ahead of
//    guests-lobby as the alphabetical buffer described above.
// 2. Shard 2 holds no video-* spec, no group-calls-large, no sharded-media and
//    nothing that sorts after seamless-renewal ('s'). All ~83s of earlier work
//    is shared by both workers, and nothing dispatches after seamless-renewal, so
//    it finishes alone at ~116.2s with no competing video/server spec on its
//    300ms ingress gap budget. moderation moved here from shard 3, alongside
//    publication from shard 1.
// 3. group-calls-large ('g') gets an early worker while diagnostics ('d')
//    buffers daily-features so the second ten-peer room dispatches later;
//    video-demand and video-receive-health ('v') start after ~78s, so
//    the ten-peer decode never competes with either receive-health video suite.
//    video-receive-health's five parallel tests keep the tail at ~113.3s; the
//    parallel daily-features, metering and repair-authority files also spread
//    across the workers instead of blocking one.
const plan = [
  [
    'video-health.spec.ts',
    'health-snapshot.spec.ts',
    'lifecycle.spec.ts',
    'recovery-crash.spec.ts',
    'lease-fanout.spec.ts',
    'guests-lobby.spec.ts',
    'audio-selection.spec.ts',
    'inventory-faults.spec.ts',
    'layer-continuity.spec.ts',
    'renewal.spec.ts',
    'sharded-media.spec.ts',
    'worker-failure.spec.ts',
    'group-join.spec.ts',
    'camera-publish.spec.ts',
  ],
  [
    'seamless-renewal.spec.ts',
    'readiness.spec.ts',
    'health-signaling.spec.ts',
    'audio-startup.spec.ts',
    'media-health.spec.ts',
    'media.spec.ts',
    'playback-lifecycle.spec.ts',
    'live-captions.spec.ts',
    'authority-wire.spec.ts',
    'group-calls.spec.ts',
    'decode-stall.spec.ts',
    'receive-health.spec.ts',
    'inventory-race.spec.ts',
    'frameworks.spec.ts',
    'room-collaboration.spec.ts',
    'platform-hooks.spec.ts',
    'group-screen.spec.ts',
    'roster.spec.ts',
    'publication.spec.ts',
    'moderation.spec.ts',
  ],
  [
    'group-calls-large.spec.ts',
    'lost-join-reply.spec.ts',
    'group-speaker.spec.ts',
    'activation.spec.ts',
    'permission-renewal.spec.ts',
    'recovery-storm.spec.ts',
    'authority-fault.spec.ts',
    'receive-stats.spec.ts',
    'central-local.spec.ts',
    'low-fps-layers.spec.ts',
    'group-mixed.spec.ts',
    'simulcast-fallback.spec.ts',
    'metering.spec.ts',
    'daily-features.spec.ts',
    'repair-authority.spec.ts',
    'video-demand.spec.ts',
    'recovery.spec.ts',
    'small-session.spec.ts',
    'video-receive-health.spec.ts',
    'diagnostics.spec.ts',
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
const workerCount = () => Math.max(1, Number(process.env.PLAYWRIGHT_WORKERS || 2));

function timeline(order) {
  const free = Array.from({length: workerCount()}, () => 0);
  return [...order].sort().map(name => {
    const at = free.indexOf(Math.min(...free));
    const start = free[at];
    free[at] += weightOf(name);
    return {name, worker: at, start, end: free[at]};
  });
}

// The atomic timeline above overstates files that run their tests in parallel:
// video-health occupies one worker for 100.5s there, but in reality each of its
// eight tests goes to whichever worker frees first. Expand those files into
// test-sized blocks so the shared tail is visible.
function parallelTimeline(order) {
  const free = Array.from({length: workerCount()}, () => 0);
  return [...order].sort().flatMap(name => {
    const tests = parallelTests[name] ?? 1;
    const each = weightOf(name) / tests;
    return Array.from({length: tests}, (_, test) => {
      const at = free.indexOf(Math.min(...free));
      const start = free[at];
      free[at] += each;
      return {name, test: tests > 1 ? test + 1 : null, worker: at, start, end: free[at]};
    });
  });
}

const makespan = order => Math.max(...timeline(order).map(row => row.end));
const parallelMakespan = order => Math.max(...parallelTimeline(order).map(row => row.end));

function tailIdle(order) {
  const ends = Array.from({length: workerCount()}, () => 0);
  for (const row of parallelTimeline(order)) ends[row.worker] = Math.max(ends[row.worker], row.end);
  return Math.max(...ends) - Math.min(...ends);
}

if (hasFrameworks) {
  process.exit(shards[index - 1].files.includes('frameworks.spec.ts') ? 0 : 1);
}

if (print) {
  if (total === 3) {
    const assignedNames = shards.flatMap(shard => shard.files);
    const missing = files.filter(name => !assignedNames.includes(name));
    const duplicates = assignedNames.filter((name, position) => assignedNames.indexOf(name) !== position);
    console.log(`Plan: ${assignedNames.length}/${files.length} specs assigned, ${duplicates.length} duplicates, ${missing.length} missing, total weight=${shards.reduce((sum, shard) => sum + shard.weight, 0).toFixed(1)}s`);
  }
  const shard = shards[index - 1];
  console.log(`Shard ${index}/${total}: weight=${shard.weight.toFixed(1)}s alphabetical makespan=${makespan(shard.files).toFixed(1)}s parallel-file makespan=${parallelMakespan(shard.files).toFixed(1)}s tail idle=${tailIdle(shard.files).toFixed(1)}s`);
  timeline(shard.files).forEach((row, position) =>
    console.log(`  ${position + 1}. w${row.worker} ${row.start.toFixed(1).padStart(4)}→${row.end.toFixed(1).padStart(4)}s ${row.name} (${weightOf(row.name).toFixed(1)}s)`),
  );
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
