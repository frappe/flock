import {existsSync} from 'node:fs';
import {Worker,type WorkerOptions} from 'node:worker_threads';
import {embedded} from '../paths.js';
import type {Spool} from './spool.js';
import type {FlushBatchSender, MeteringSample, NextBatch, RetirementCursor} from './types.js';

type BaseSpoolHealth = ReturnType<Spool['health']>;
type TimeoutEvent =
  | {event: 'metering_spool_ready_timeout'; timeoutMs: number}
  | {event: 'metering_spool_hang_timeout'; op: string; timeoutMs: number};
export type SpoolWorkerCall =
  | {id: number; op: 'observeMany'; args: [samples: MeteringSample[], force: boolean, promptConnections: string[], changedConnections: string[]]}
  | {id: number; op: 'checkpoint'; args: [connections?: string[]]}
  | {id: number; op: 'finish'; args: [source: string]}
  | {id: number; op: 'complete'; args: [sample: MeteringSample]}
  | {id: number; op: 'nextBatch'; args: [maxBatch: number]}
  | {id: number; op: 'ackBatch'; args: [ids: number[], acceptedCount: number, requestMs: number, errorCode?: string]}
  | {id: number; op: 'retirementCandidates'; args: []}
  | {id: number; op: 'commitRetirement'; args: [candidates: RetirementCursor[], retired: RetirementCursor[]]}
  | {id: number; op: 'close'; args: []};
export type AsyncSpoolHealth = BaseSpoolHealth & {
  spoolAlive: boolean;
  lastWriteAt: number | null;
  restarts: number;
};
export type SpoolLimits = {maxPendingBytes?: number; maxActive?: number; maxCursors?: number};

function envMs(name: string, fallback: number, min: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

function createDefaultSpoolWorker(workerOptions: WorkerOptions): Worker {
  const sibling = new URL('./spool-worker.js', import.meta.url);
  if (embedded || existsSync(sibling)) return new Worker(sibling, workerOptions);
  const bundled = new URL('./metering/spool-worker.js', import.meta.url);
  if (existsSync(bundled)) return new Worker(bundled, workerOptions);
  const dist = new URL('../../dist/metering/spool-worker.js', import.meta.url);
  if (existsSync(dist)) return new Worker(dist, workerOptions);
  throw new Error(`Compiled metering spool worker not found at ${sibling.href}, ${bundled.href}, or ${dist.href}`);
}

export class AsyncSpool {
  private worker!: Worker;
  private readonly dbPath: string;
  private readonly maxPending: number;
  private readonly limits: SpoolLimits;
  private sequence = 0;
  private pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: Error) => void}>();
  private closed = false;
  private alive = false;
  private lastWriteAt: number | null = null;
  private cachedHealth: BaseSpoolHealth;
  private restarts = 0;
  private respawnAttempts = 0;
  private restartDelayMs: number;
  private readonly restartBaseMs: number;
  private readonly callTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly workerScript?: string;
  private restartTimer?: ReturnType<typeof setTimeout>;
  private respawning = false;
  private workerEpoch = 0;
  private lastDeadLogAt = 0;

  private constructor(
    path: string,
    maxPending = 100000,
    limits: SpoolLimits = {},
    options: {workerScript?: string; callTimeoutMs?: number; readyTimeoutMs?: number} = {},
  ) {
    this.dbPath = path;
    this.maxPending = maxPending;
    this.limits = limits;
    this.workerScript = options.workerScript;
    this.restartBaseMs = envMs('FLOCK_SPOOL_RESTART_MS', 1000, 50);
    this.restartDelayMs = this.restartBaseMs;
    this.callTimeoutMs = options.callTimeoutMs ?? envMs('FLOCK_SPOOL_CALL_TIMEOUT_MS', 15_000, 500);
    this.readyTimeoutMs = options.readyTimeoutMs ?? envMs('FLOCK_SPOOL_READY_TIMEOUT_MS', 15_000, 500);
    const limit = limits.maxCursors ?? 100000;
    this.cachedHealth = {
      pending: 0,
      cursors: {used: 0, limit, full: false},
      lastBatch: undefined,
      deferred: 0,
      deferredBlocked: false,
      oldestPendingAgeSeconds: null,
      deliveryRecordsPerSecond: 0,
      rejected: null,
    };
  }

  private markDead(reason: unknown) {
    const wasAlive = this.alive;
    this.alive = false;
    const now = Date.now();
    if (!wasAlive || now - this.lastDeadLogAt < 10_000) return;
    this.lastDeadLogAt = now;
    console.error(JSON.stringify({event: 'metering_spool_dead', reason: String(reason), lastWriteAt: this.lastWriteAt}));
  }

  private awaitReply<T>(
    id: number,
    epoch: number,
    worker: Worker,
    timeoutMs: number,
    timeoutError: string,
    timeoutEvent: TimeoutEvent,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(timeoutError));
        if (epoch === this.workerEpoch && !this.closed) {
          this.markDead(timeoutError);
          console.error(JSON.stringify(timeoutEvent));
          void worker.terminate().catch(() => {});
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: value => {
          clearTimeout(timer);
          // SAFETY: Worker response matches the op's typed AsyncSpool request contract.
          resolve(value as T);
        },
        reject: err => { clearTimeout(timer); reject(err); },
      });
    });
  }

  private spawnWorker(isRespawn: boolean): Promise<void> {
    const epoch = ++this.workerEpoch;
    const execArgv = process.execArgv.filter((arg, i, all) => !arg.startsWith('--input-type') && all[i - 1] !== '--input-type');
    const workerOptions: WorkerOptions = {
      workerData: {path: this.dbPath, maxPending: this.maxPending, limits: this.limits, recover: !isRespawn},
    };
    if (execArgv.length !== process.execArgv.length) workerOptions.execArgv = execArgv;
    const worker = this.workerScript
      ? new Worker(this.workerScript, workerOptions)
      : createDefaultSpoolWorker(workerOptions);
    this.worker = worker;
    const readyPromise = this.awaitReply<void>(
      0, epoch, worker, this.readyTimeoutMs, 'metering_spool_ready_timeout',
      {event: 'metering_spool_ready_timeout', timeoutMs: this.readyTimeoutMs},
    );
    worker.on('message', (msg: {id: number; ready?: boolean; result?: unknown; health?: BaseSpoolHealth; lastWriteAt?: number | null; error?: string}) => {
      if (epoch !== this.workerEpoch) return;
      if (msg.health) this.cachedHealth = msg.health;
      if (typeof msg.lastWriteAt === 'number') this.lastWriteAt = msg.lastWriteAt;
      if (msg.id === 0 && msg.ready && !isRespawn) this.alive = true;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) waiter.reject(new Error(msg.error));
      else waiter.resolve(msg.result);
    });
    const handleFailure = (error: Error) => {
      if (epoch !== this.workerEpoch) return;
      this.markDead(error.message);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
      if (!this.closed) this.scheduleRespawn();
    };
    worker.on('error', err => handleFailure(err instanceof Error ? err : new Error(String(err))));
    worker.on('exit', code => {
      handleFailure(new Error(`Metering spool worker exited (${code})`));
    });
    return readyPromise;
  }

  private scheduleRespawn() {
    if (this.closed || this.respawning || this.restartTimer) return;
    const delayMs = this.restartDelayMs;
    this.restartDelayMs = Math.min(this.restartDelayMs * 2, 15_000);
    this.respawnAttempts++;
    console.error(JSON.stringify({event: 'metering_spool_restarting', attempt: this.respawnAttempts, delayMs}));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.closed || this.respawning) return;
      this.respawning = true;
      void (async () => {
        try {
          await this.spawnWorker(true);
          if (this.closed) return;
          this.restarts++;
          this.respawnAttempts = 0;
          this.restartDelayMs = this.restartBaseMs;
          this.alive = true;
          console.error(JSON.stringify({event: 'metering_spool_recovered', restarts: this.restarts}));
        } catch (error) {
          this.markDead(error);
          console.error(JSON.stringify({event: 'metering_spool_restart_failed', error: String(error)}));
          await this.worker?.terminate().catch(() => {});
          this.respawning = false;
          if (!this.closed) this.scheduleRespawn();
        } finally {
          this.respawning = false;
        }
      })();
    }, delayMs);
    this.restartTimer.unref();
  }

  static async open(
    path: string,
    maxPending = 100000,
    limits: SpoolLimits = {},
    options: {workerScript?: string; callTimeoutMs?: number; readyTimeoutMs?: number} = {},
  ): Promise<AsyncSpool> {
    const spool = new AsyncSpool(path, maxPending, limits, options);
    try {
      await spool.spawnWorker(false);
      return spool;
    } catch (error) {
      await spool.close();
      throw error;
    }
  }

  private callDirect<T = void>(op: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('metering_spool_closed'));
    const id = ++this.sequence;
    const promise = this.awaitReply<T>(
      id, this.workerEpoch, this.worker, this.callTimeoutMs, `metering_spool_timeout:${op}`,
      {event: 'metering_spool_hang_timeout', op, timeoutMs: this.callTimeoutMs},
    );
    this.worker.postMessage({id, op, args});
    return promise;
  }

  private call<T = void>(op: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('metering_spool_closed'));
    if (!this.alive) return Promise.reject(new Error('metering_spool_unavailable'));
    return this.callDirect<T>(op, ...args);
  }

  observeMany(samples: MeteringSample[], force = false, promptConnections: ReadonlySet<string> = new Set(), changedConnections: string[] = []) {
    return this.call('observeMany', samples, force, [...promptConnections], changedConnections);
  }

  checkpoint(connections?: string[]) { return this.call('checkpoint', connections); }

  finish(source: string) { return this.call('finish', source); }

  complete(sample: MeteringSample) { return this.call('complete', sample); }

  async flushBatch(
    send: FlushBatchSender,
    maxBatch = 128,
    keepGoing = () => true,
  ) {
    while (keepGoing() && this.alive && !this.closed) {
      const next = await this.call<NextBatch | null>('nextBatch', maxBatch);
      if (!next) break;
      const started = performance.now();
      const result = await send(next.checkpoints);
      const requestMs = performance.now() - started;
      if (!Array.isArray(result.results) || result.results.length > next.ids.length ||
          result.results.some(r => r.accepted !== true)) {
        throw Error('usage_not_accepted');
      }
      await this.call('ackBatch', next.ids, result.results.length, requestMs, result.error?.code);
      if (result.error) throw Error(result.error.code);
      if (result.results.length !== next.ids.length) throw Error('usage_not_accepted');
    }
  }

  async retire(confirm: (sources: RetirementCursor[]) => Promise<{retired: RetirementCursor[]}>) {
    if (!this.alive || this.closed) return;
    const candidates = await this.call<RetirementCursor[]>('retirementCandidates');
    if (!candidates.length) return;
    const result = await confirm(candidates);
    if (!Array.isArray(result.retired)) throw Error('invalid_retirement_receipt');
    await this.call('commitRetirement', candidates, result.retired);
  }

  health(): AsyncSpoolHealth {
    return {
      ...this.cachedHealth,
      spoolAlive: this.alive,
      lastWriteAt: this.lastWriteAt,
      restarts: this.restarts,
    };
  }

  async testTerminateWorker() {
    await this.worker.terminate();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    try {
      if (this.alive) {
        const id = ++this.sequence;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { this.pending.delete(id); resolve(); }, 3000);
          timer.unref?.();
          this.pending.set(id, {
            resolve: () => { clearTimeout(timer); resolve(); },
            reject: () => { clearTimeout(timer); resolve(); },
          });
          this.worker.postMessage({id, op: 'close', args: []});
        });
      }
    } finally {
      this.alive = false;
      await this.worker?.terminate().catch(() => {});
    }
  }
}
