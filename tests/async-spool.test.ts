import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {AsyncSpool} from '../packages/server/src/metering/async-spool.js';
import {metering} from '../packages/server/src/metering/gateway.js';
import type {MeteringCheckpoint, RetirementCursor} from '../packages/server/src/metering/types.js';

test('AsyncSpool retries a worker that fails during startup and respawns cleanly', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.dev/spool-respawn-fail-'));
  const prevRestartMs = process.env.FLOCK_SPOOL_RESTART_MS;
  process.env.FLOCK_SPOOL_RESTART_MS = '120';
  let spool: AsyncSpool | undefined;
  try {
    const realWorker = resolve(process.cwd(), 'packages/server/dist/metering/spool-worker.js');
    const counterFile = join(dir, 'spawns.txt');
    const mockWorker = join(dir, 'fail-second-spawn-worker.mjs');
    await writeFile(
      mockWorker,
      `import {existsSync, readFileSync, writeFileSync} from 'node:fs';
const cf = ${JSON.stringify(counterFile)};
const n = (existsSync(cf) ? Number(readFileSync(cf, 'utf8')) : 0) + 1;
writeFileSync(cf, String(n));
if (n === 2) throw new Error('injected_startup_failure');
await import(${JSON.stringify(realWorker)});
`,
    );
    spool = await AsyncSpool.open(join(dir, 'spool.sqlite'), 100000, {}, {workerScript: mockWorker});
    assert.equal(spool.health().spoolAlive, true);
    await spool.testTerminateWorker();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (spool.health().spoolAlive && spool.health().restarts >= 1) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(spool.health().spoolAlive, true, 'Spool remained permanently dead after a worker failed during respawn startup');
    assert.ok(spool.health().restarts >= 1);
  } finally {
    await spool?.close();
    if (prevRestartMs === undefined) delete process.env.FLOCK_SPOOL_RESTART_MS;
    else process.env.FLOCK_SPOOL_RESTART_MS = prevRestartMs;
    await rm(dir, {recursive: true, force: true});
  }
});

test('in-process worker respawn reopens the spool without closing live sources', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.dev/spool-respawn-continuity-'));
  const prevRestartMs = process.env.FLOCK_SPOOL_RESTART_MS;
  process.env.FLOCK_SPOOL_RESTART_MS = '120';
  let spool: AsyncSpool | undefined;
  try {
    const sample = {
      project: 'p',
      source_id: 'live',
      boot_id: 'boot',
      execution_generation: 'g',
      leg_type: 'sfu_egress',
      cumulative: '100',
      window_start: '2026-12-07 00:00:00',
      window_end: '2026-12-07 00:00:01',
    };
    spool = await AsyncSpool.open(join(dir, 'spool.sqlite'));
    const live = spool;
    await live.observeMany([sample], true);
    await live.testTerminateWorker();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (live.health().spoolAlive && live.health().restarts >= 1) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(live.health().spoolAlive, true, 'Spool did not respawn in-process');
    await live.observeMany([{...sample, cumulative: '200', window_start: sample.window_end, window_end: '2026-12-07 00:00:02'}], true);
    const tails = new Set<string>();
    const sent: any[] = [];
    await live.flushBatch(async checkpoints => {
      for (const checkpoint of checkpoints) {
        if (checkpoint.reason === 'gateway_restart') tails.add(checkpoint.source_id);
        else if (tails.has(checkpoint.source_id)) throw Error('source_closed');
        sent.push(checkpoint);
      }
      return {results: checkpoints.map(() => ({accepted: true}))};
    });
    assert.equal(tails.size, 0, 'in-process respawn closed a live source into a gateway_restart tail');
    assert.deepEqual(sent.map(row => row.cumulative), ['100', '200']);
  } finally {
    await spool?.close();
    if (prevRestartMs === undefined) delete process.env.FLOCK_SPOOL_RESTART_MS;
    else process.env.FLOCK_SPOOL_RESTART_MS = prevRestartMs;
    await rm(dir, {recursive: true, force: true});
  }
});

test('AsyncSpool fails closed on call hang timeout, terminates wedged worker, and respawns cleanly', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.dev/spool-hang-timeout-'));
  const prevRestartMs = process.env.FLOCK_SPOOL_RESTART_MS;
  process.env.FLOCK_SPOOL_RESTART_MS = '120';
  let spool: AsyncSpool | undefined;
  try {
    const realWorker = resolve(process.cwd(), 'packages/server/dist/metering/spool-worker.js');
    const counterFile = join(dir, 'spawns.txt');
    const hangWorker = join(dir, 'hang-once-worker.mjs');
    await writeFile(
      hangWorker,
      `import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {parentPort} from 'node:worker_threads';
const cf = ${JSON.stringify(counterFile)};
const n = (existsSync(cf) ? Number(readFileSync(cf, 'utf8')) : 0) + 1;
writeFileSync(cf, String(n));
if (n === 1) {
  parentPort.postMessage({id: 0, ready: true});
  parentPort.on('message', msg => {
    if (msg.op === 'checkpoint') return;
    if (msg.op === 'close') { parentPort.postMessage({id: msg.id, result: true}); process.exit(0); }
    parentPort.postMessage({id: msg.id, result: undefined});
  });
} else {
  await import(${JSON.stringify(realWorker)});
}
`,
    );
    spool = await AsyncSpool.open(join(dir, 'spool.sqlite'), 100000, {}, {
      workerScript: hangWorker,
      callTimeoutMs: 150,
      readyTimeoutMs: 5000,
    });
    assert.equal(spool.health().spoolAlive, true);
    await assert.rejects(() => spool!.checkpoint(), /metering_spool_timeout:checkpoint/);
    assert.equal(spool.health().spoolAlive, false, 'Spool must fail closed immediately on call hang timeout');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (spool.health().spoolAlive && spool.health().restarts >= 1) break;
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(spool.health().spoolAlive, true, 'Spool did not respawn after hang timeout');
    assert.ok(spool.health().restarts >= 1);
    await spool.checkpoint();
  } finally {
    await spool?.close();
    if (prevRestartMs === undefined) delete process.env.FLOCK_SPOOL_RESTART_MS;
    else process.env.FLOCK_SPOOL_RESTART_MS = prevRestartMs;
    await rm(dir, {recursive: true, force: true});
  }
});

test('a transport closed while the spool is dead finishes after respawn instead of staying active', {timeout: 30_000}, async () => {
  const dir = await mkdtemp(join(process.cwd(), '.dev/spool-gateway-recovery-'));
  const prevRestartMs = process.env.FLOCK_SPOOL_RESTART_MS;
  const prevDataDir = process.env.FLOCK_DATA_DIR;
  process.env.FLOCK_SPOOL_RESTART_MS = '1200';
  process.env.FLOCK_DATA_DIR = dir;
  let meter: Awaited<ReturnType<typeof metering>> | undefined;
  try {
    const rows: any[] = [];
    meter = await metering({
      call: (async (method: 'usage-checkpoints' | 'usage-retirement', body: {checkpoints?: MeteringCheckpoint[]; sources?: RetirementCursor[]}) => {
        if (method === 'usage-retirement') return {retired: body.sources ?? []};
        const checkpoints = body.checkpoints ?? [];
        rows.push(...checkpoints);
        return {results: checkpoints.map(() => ({accepted: true}))};
      }) as Parameters<typeof metering>[0]['call'],
    }, 'recovery');
    const transport = Object.assign(new EventEmitter(), {
      id: 'recovered',
      closed: false,
      dtlsState: 'connected',
      iceState: 'connected',
      iceSelectedTuple: {remotePort: 51000},
      getStats: async () => [{bytesSent: 1000}],
    });
    meter.track(transport as any, {project: 'p', connection: 'c', execution_generation: 'g', jti: 'j', exp: Math.ceil(Date.now() / 1000) + 60});
    await meter.tick();
    await meter.testKillSpoolWorker();
    const dead = Date.now() + 5000;
    while (Date.now() < dead && meter.health().spoolAlive) await new Promise(r => setTimeout(r, 20));
    assert.equal(meter.health().spoolAlive, false, 'spool worker did not report dead');
    transport.closed = true;
    await meter.tick();
    const respawned = Date.now() + 10_000;
    while (Date.now() < respawned && !meter.health().spoolAlive) await new Promise(r => setTimeout(r, 50));
    assert.equal(meter.health().spoolAlive, true, 'spool did not respawn');
    await meter.tick();
    await meter.checkpoint('c');
    const source = 'recovered-' + new Date().toISOString().slice(0, 7);
    const delivered = Date.now() + 10_000;
    while (Date.now() < delivered && !rows.some(row => row.source_id === source && row.reason === 'unprovable_close_tail')) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(rows.some(row => row.source_id === source && row.reason === 'unprovable_close_tail'), 'closed transport never emitted an unprovable close tail');
    const before = rows.filter(row => row.source_id === source).length;
    await meter.tick();
    await meter.checkpoint('c');
    await new Promise(r => setTimeout(r, 700));
    assert.equal(rows.filter(row => row.source_id === source).length, before, 'closed transport remained active after its close tail');
  } finally {
    await meter?.close();
    if (prevRestartMs === undefined) delete process.env.FLOCK_SPOOL_RESTART_MS;
    else process.env.FLOCK_SPOOL_RESTART_MS = prevRestartMs;
    if (prevDataDir === undefined) delete process.env.FLOCK_DATA_DIR;
    else process.env.FLOCK_DATA_DIR = prevDataDir;
    await rm(dir, {recursive: true, force: true});
  }
});

test('AsyncSpool enforces startup readyTimeoutMs when a worker hangs before becoming ready', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.dev/spool-ready-timeout-'));
  try {
    const silentWorker = join(dir, 'silent-worker.mjs');
    await writeFile(silentWorker, 'setInterval(() => {}, 1000);\n');
    await assert.rejects(
      () => AsyncSpool.open(join(dir, 'spool.sqlite'), 100000, {}, {
        workerScript: silentWorker,
        readyTimeoutMs: 150,
      }),
      /metering_spool_ready_timeout/,
    );
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
