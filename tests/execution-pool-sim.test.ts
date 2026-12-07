import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {AuthError} from '../packages/server/src/auth.js';
import {ExecutionPool, type PoolDeps, type SupervisorLike} from '../packages/server/src/execution.js';

class FakeWorker extends EventEmitter {
  readonly observer = new EventEmitter();
  closed = false;
  subprocessClosed = false;
  dumpBehavior: () => Promise<unknown> = async () => ({});
  usageBehavior: () => Promise<{ru_utime: number; ru_stime: number; ru_maxrss: number}> = async () => ({
    ru_utime: 1, ru_stime: 1, ru_maxrss: 1024,
  });

  constructor(readonly pid: number, readonly started: string, readonly supervisor: FakeSupervisor, private onStop: (pid: number) => void) {
    super();
  }

  async createWebRtcServer() { return {id: 'rtc-' + this.pid}; }

  async createRouter() {
    const router = {
      id: 'router-' + this.pid + '-' + Math.random().toString(16).slice(2, 6),
      closed: false,
      observer: new EventEmitter(),
      close() { this.closed = true; },
      async dump() { return {transportIds: [], mapConsumerIdProducerId: [], mapProducerIdConsumerIds: []}; },
      async createAudioLevelObserver() { return new EventEmitter(); },
    };
    this.observer.emit('newrouter', router);
    return router;
  }

  dump() { return this.dumpBehavior(); }
  getResourceUsage() { return this.usageBehavior(); }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.subprocessClosed = true;
    this.onStop(this.pid);
    this.emit('subprocessclose');
  }

  crash(stillAliveUntilKill = false) {
    if (this.closed) return;
    this.closed = true;
    if (!stillAliveUntilKill) {
      this.subprocessClosed = true;
      this.onStop(this.pid);
    }
    this.emit('died');
  }
}

class FakeSupervisor implements SupervisorLike {
  available = true;
  closed = false;
  readonly workers = new Set<FakeWorker>();
  constructor(readonly id: number, private onFailure: () => void) {}

  fail() {
    if (!this.available) return;
    this.available = false;
    for (const w of this.workers) w.close();
    this.onFailure();
  }

  async close() {
    this.available = false;
    this.closed = true;
    for (const w of this.workers) w.close();
  }
}

function createHarness() {
  let nextPid = 1000;
  let nextSup = 1;
  const alivePids = new Map<number, string>();
  const allWorkers = new Map<number, FakeWorker>();
  const supervisors: FakeSupervisor[] = [];
  const retiredBeforeStop: string[] = [];
  const retiredGenerations = new Set<string>();
  const shardPid = new Map<string, {pid: number; started: string}>();
  let failNextSpawns = 0;
  let failNextRetires = 0;
  let failNonTransientRetires = 0;
  let controlDown = false;
  let blockRetire: Promise<void> | undefined;

  const store = {
    async call<T = any>(method: string, body: any): Promise<T> {
      if (method === 'health') return {status: 'ok', execution_protocols: [1, 2], execution_cohorts: true} as T;
      if (method === 'lease') {
        const pid = Number(body.worker_id);
        const w = allWorkers.get(pid);
        if (w) shardPid.set(body.generation, {pid, started: w.started});
        return {ok: true} as T;
      }
      if (method === 'retire') {
        if (blockRetire) await blockRetire;
        if (controlDown) throw new AuthError('control_unavailable', 'Control unreachable');
        if (failNonTransientRetires > 0) {
          failNonTransientRetires--;
          throw new AuthError('scope_mismatch', 'Non-transient retire error');
        }
        if (failNextRetires > 0) {
          failNextRetires--;
          throw new AuthError('control_unavailable', 'Transient Control blip');
        }
        const info = shardPid.get(body.generation);
        if (info && alivePids.get(info.pid) === info.started) {
          retiredBeforeStop.push(body.generation);
        }
        retiredGenerations.add(body.generation);
        return {ok: true} as T;
      }
      throw new Error('Unexpected store method ' + method);
    },
  };

  const deps: Partial<PoolDeps> = {
    startSupervisor: async onFailure => {
      const sup = new FakeSupervisor(nextSup++, onFailure);
      supervisors.push(sup);
      return sup;
    },
    createWorker: async (_settings, sup) => {
      if (failNextSpawns > 0) {
        failNextSpawns--;
        throw new Error('Simulated spawn failure');
      }
      const pid = ++nextPid;
      const started = 'start-' + pid;
      alivePids.set(pid, started);
      const fakeSup = sup as FakeSupervisor;
      const worker = new FakeWorker(pid, started, fakeSup, p => alivePids.delete(p));
      allWorkers.set(pid, worker);
      fakeSup.workers.add(worker);
      return worker as any;
    },
    readProcessStart: pid => alivePids.get(pid) ?? 'missing',
    isProcessAlive: (pid, started) => alivePids.get(pid) === started,
    killProcess: pid => {
      alivePids.delete(pid);
      const w = allWorkers.get(pid);
      if (w && !w.subprocessClosed) {
        w.subprocessClosed = true;
        w.emit('subprocessclose');
      }
    },
    verifyUdp: async () => ({ok: true, policy: 'warn', receive: 0, send: 0} as any),
    delay: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))),
  };

  return {
    store,
    deps,
    alivePids,
    allWorkers,
    supervisors,
    retiredBeforeStop,
    retiredGenerations,
    setFailSpawns: (n: number) => { failNextSpawns = n; },
    setFailRetires: (n: number) => { failNextRetires = n; },
    setFailNonTransientRetires: (n: number) => { failNonTransientRetires = n; },
    setControlDown: (down: boolean) => { controlDown = down; },
    setBlockRetire: (p: Promise<void> | undefined) => { blockRetire = p; },
  };
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise(r => setTimeout(r, 5));
  }
  assert.ok(cond(), 'Timed out waiting for condition');
}

test('ExecutionPool slot epochs prevent stale recover() from overwriting restarted slots or leaking workers', async () => {
  const h = createHarness();
  const pool = await ExecutionPool.create(h.store, {
    base: 50180, count: 2, fixture: true, receive: 1024, send: 1024,
    supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
    placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
  });
  try {
    const res = await pool.reserve('proj', 'sess-1');
    const slot0Pid = res.shard.worker.pid;
    let releaseRetire!: () => void;
    h.setBlockRetire(new Promise<void>(r => { releaseRetire = r; }));

    h.allWorkers.get(slot0Pid)!.crash(true);
    await new Promise(r => setTimeout(r, 20));
    h.supervisors[0].fail();
    await new Promise(r => setTimeout(r, 20));
    releaseRetire();
    h.setBlockRetire(undefined);

    await waitUntil(() => pool.authorityAvailable && !pool.degraded);
    await new Promise(r => setTimeout(r, 40));

    const states = pool.slotStates();
    assert.equal(states.length, 2);
    assert.ok(states.every(s => s.state === 'live' && s.available));
    assert.equal(h.alivePids.size, 2);
    for (const s of states) assert.ok(h.alivePids.has(s.pid));
    assert.equal(h.supervisors.filter(s => !s.closed).length, 1);
    assert.deepEqual(h.retiredBeforeStop, []);
    assert.ok(h.retiredGenerations.has(res.shard.generation));
  } finally {
    await pool.close();
  }
  assert.equal(h.alivePids.size, 0);
  assert.equal(h.supervisors.filter(s => !s.closed).length, 0);
});

test('ExecutionPool restartSupervisor retries partial slot spawn failures without leaking supervisors or healthy slots', async () => {
  const h = createHarness();
  const pool = await ExecutionPool.create(h.store, {
    base: 50180, count: 3, fixture: true, receive: 1024, send: 1024,
    supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
    placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
  });
  try {
    h.setFailSpawns(2);
    h.supervisors[0].fail();
    await waitUntil(() => pool.authorityAvailable && !pool.degraded);
    await new Promise(r => setTimeout(r, 30));

    assert.equal(h.supervisors.length, 2);
    assert.equal(h.supervisors.filter(s => !s.closed).length, 1);
    assert.equal(h.alivePids.size, 3);
    assert.ok(pool.slotStates().every(s => s.state === 'live'));
  } finally {
    await pool.close();
  }
  assert.equal(h.alivePids.size, 0);
});

test('ExecutionPool requires two consecutive channel timeouts before evicting a healthy worker', async () => {
  const h = createHarness();
  const pool = await ExecutionPool.create(h.store, {
    base: 50180, count: 1, fixture: true, receive: 1024, send: 1024,
    channelTimeoutMs: 40, supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
    placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
  });
  try {
    const initialPid = pool.slotStates()[0].pid;
    const worker = h.allWorkers.get(initialPid)!;

    let calls = 0;
    worker.dumpBehavior = () => {
      calls++;
      if (calls === 1) return new Promise(() => {});
      return Promise.resolve({});
    };
    await assert.rejects(() => pool.barrier(), /timed out/);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(pool.slotStates()[0].pid, initialPid);
    assert.equal(pool.slotStates()[0].state, 'live');

    worker.dumpBehavior = () => new Promise(() => {});
    await assert.rejects(() => pool.barrier(), /timed out/);
    await waitUntil(() => pool.slotStates()[0].pid !== initialPid && pool.slotStates()[0].state === 'live');
    assert.equal(h.alivePids.size, 1);
  } finally {
    await pool.close();
  }
  assert.equal(h.alivePids.size, 0);
});

test('ExecutionPool coalesces concurrent timeouts from one stall into a single confirmation probe', async () => {
  const h = createHarness();
  const pool = await ExecutionPool.create(h.store, {
    base: 50180, count: 1, fixture: true, receive: 1024, send: 1024,
    channelTimeoutMs: 40, supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
    placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
  });
  try {
    const initialPid = pool.slotStates()[0].pid;
    const worker = h.allWorkers.get(initialPid)!;
    let calls = 0;
    worker.dumpBehavior = () => {
      calls++;
      if (calls <= 3) return new Promise(() => {});
      return Promise.resolve({});
    };
    const results = await Promise.allSettled([pool.barrier(), pool.barrier(), pool.barrier()]);
    assert.equal(results.filter(r => r.status === 'rejected').length, 3);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(pool.slotStates()[0].pid, initialPid, 'Healthy worker falsely evicted on single-stall concurrent timeouts');
    assert.equal(pool.slotStates()[0].state, 'live');
  } finally {
    await pool.close();
  }
});

test('ExecutionPool recovers from non-transient retire errors and respawns under a new cohort during Control outage', async () => {
  const h = createHarness();
  const pool = await ExecutionPool.create(h.store, {
    base: 50180, count: 2, fixture: true, receive: 1024, send: 1024,
    supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
    placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
  });
  try {
    const r1 = await pool.reserve('proj', 'sess-nt');
    h.setFailNonTransientRetires(1);
    h.allWorkers.get(r1.shard.worker.pid)!.crash();
    await waitUntil(() => !pool.degraded && pool.slotStates().every(s => s.state === 'live'));
    assert.equal(h.alivePids.size, 2);

    const r2 = await pool.reserve('proj', 'sess-outage');
    h.setControlDown(true);
    h.supervisors[0].fail();
    await waitUntil(() => pool.authorityAvailable && !pool.degraded);
    assert.equal(pool.unretiredCount(), 1);
    assert.deepEqual(h.retiredBeforeStop, []);

    h.setControlDown(false);
    await pool.sweepUnretired();
    assert.equal(pool.unretiredCount(), 0);
    assert.ok(h.retiredGenerations.has(r2.shard.generation));
  } finally {
    await pool.close();
  }
});

test('ExecutionPool multi-seed randomized chaos fuzz preserves zero orphans, zero premature retires and full convergence', async () => {
  for (const initialSeed of [0x5f3759df, 0x12345678, 0xdeadbeef]) {
    const h = createHarness();
    const pool = await ExecutionPool.create(h.store, {
      base: 50180, count: 4, fixture: true, receive: 1024, send: 1024,
      channelTimeoutMs: 30, supervisorRestartMs: 10, retryBaseMs: 5, pauseGraceMs: 0,
      placementMetrics: {cpuPercent: () => 10}, deps: h.deps,
    });
    let seed = initialSeed;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    try {
      for (let step = 0; step < 40; step++) {
        const action = rand();
        if (action < 0.25 && pool.authorityAvailable && !pool.degraded) {
          const res = await pool.reserve('proj', 'sess-' + (step % 5)).catch(() => undefined);
          res?.release();
        } else if (action < 0.50) {
          const states = pool.slotStates();
          const pick = states[Math.floor(rand() * states.length)];
          const w = h.allWorkers.get(pick.pid);
          if (w && !w.closed) w.crash(rand() < 0.5);
        } else if (action < 0.65) {
          const liveSup = h.supervisors.find(s => s.available);
          liveSup?.fail();
        } else if (action < 0.78) {
          h.setFailSpawns(1);
        } else if (action < 0.88) {
          h.setFailRetires(1);
        } else {
          h.setFailNonTransientRetires(1);
        }
        await new Promise(r => setTimeout(r, 6));
      }
      h.setFailSpawns(0);
      h.setFailRetires(0);
      h.setFailNonTransientRetires(0);
      await waitUntil(() => pool.authorityAvailable && !pool.degraded, 5000);
      await pool.sweepUnretired();
      await new Promise(r => setTimeout(r, 30));

      const states = pool.slotStates();
      assert.equal(states.length, 4);
      assert.ok(states.every(s => s.state === 'live' && s.available));
      assert.equal(h.alivePids.size, 4, `seed ${initialSeed}: expected 4 live workers, found ${h.alivePids.size}`);
      for (const s of states) assert.ok(h.alivePids.has(s.pid));
      assert.equal(h.supervisors.filter(s => !s.closed).length, 1);
      assert.deepEqual(h.retiredBeforeStop, []);
    } finally {
      await pool.close();
    }
    assert.equal(h.alivePids.size, 0);
    assert.equal(h.supervisors.filter(s => !s.closed).length, 0);
  }
});
