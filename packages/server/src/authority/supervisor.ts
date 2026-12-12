import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import type {types} from 'mediasoup';
import {repoRoot} from '../paths.js';

let bootAnchorUptime = -1;
let bootAnchorPerf = 0;
let lastBootMs = 0;
export const bootMs = () => {
  const perf = performance.now();
  if (bootAnchorUptime < 0 || perf - bootAnchorPerf >= 100) {
    const fresh = Math.floor(Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000);
    bootAnchorUptime = Math.max(lastBootMs, fresh);
    bootAnchorPerf = perf;
  }
  const value = bootAnchorUptime + Math.floor(perf - bootAnchorPerf);
  if (value > lastBootMs) lastBootMs = value;
  return lastBootMs;
};
const heartbeatMs = 100;
const defaultHeartbeatTimeoutMs = 1000;
const defaultCloseMarginMs = 500;
const stopMarginMs = 20;
const confirmDumpTimeoutMs = 2500;
const confirmRetryDelayMs = 50;
const confirmRetryMaxDelayMs = 1000;
const expired = () => new Error('flock_deadline_expired');

function configuredMs(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms).unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

type Resource = types.Transport | types.Producer | types.Consumer;
class ReservationToken {}
type TrackedTarget = Resource | ReservationToken;
type WorkerControlMessage = {pid: number; started: string} | {pid: number; deadline: number | null};
type Reply = {resolve: () => void; reject: (error: Error) => void};
type Registration = {arm: (deadline: number) => Promise<void>};
type HeapEntry<K> = {deadline: number; key: K};
type DumpableWorker = Pick<types.Worker, 'dump'>;
type CloseConfirmWorker = Pick<types.Worker, 'closed' | 'dump'>;
type DumpState = {
  active?: Promise<void>;
  queued?: Promise<void>;
};

const workerDumps = new WeakMap<DumpableWorker, DumpState>();

export function coalescedWorkerDump(worker: DumpableWorker, timeoutMs: number): Promise<void> {
  let state = workerDumps.get(worker);
  if (!state) {
    state = {};
    workerDumps.set(worker, state);
  }
  const currentState = state;
  const invokeDump = () => {
    try {
      return Promise.resolve(worker.dump()).then(() => {});
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const startDump = (): Promise<void> => {
    const trackedRun = invokeDump().then(
      () => {
        if (currentState.active === trackedRun) currentState.active = undefined;
      },
      error => {
        if (currentState.active === trackedRun) currentState.active = undefined;
        throw error;
      },
    );
    void trackedRun.catch(() => {});
    currentState.active = trackedRun;
    return trackedRun;
  };
  let target: Promise<void>;
  if (!currentState.active && !currentState.queued) {
    target = startDump();
  } else {
    if (!currentState.queued) {
      const previous = currentState.active!;
      const queued = previous.catch(() => {}).then(() => {
        if (currentState.queued === queued) currentState.queued = undefined;
        return startDump();
      });
      void queued.catch(() => {});
      currentState.queued = queued;
    }
    target = currentState.queued;
  }
  return withTimeout(target, timeoutMs, 'worker.dump');
}

export class DeadlineTracker<K> {
  private deadlines = new Map<K, number>();
  private heap: HeapEntry<K>[] = [];

  get size() {
    return this.deadlines.size;
  }

  has(key: K) {
    return this.deadlines.has(key);
  }

  get(key: K) {
    return this.deadlines.get(key);
  }

  set(key: K, deadline: number) {
    if (this.deadlines.get(key) === deadline) return;
    this.deadlines.set(key, deadline);
    this.push({deadline, key});
    if (this.heap.length > Math.max(64, this.deadlines.size * 4)) {
      this.compact();
    }
  }

  delete(key: K) {
    const deleted = this.deadlines.delete(key);
    if (!deleted) return false;
    if (this.deadlines.size === 0) {
      this.heap.length = 0;
    } else if (this.heap.length > Math.max(64, this.deadlines.size * 4)) {
      this.compact();
    }
    return true;
  }

  min(): number | null {
    while (this.heap.length > 0) {
      const top = this.heap[0]!;
      if (this.deadlines.get(top.key) === top.deadline) {
        return top.deadline;
      }
      this.pop();
    }
    return null;
  }

  private push(entry: HeapEntry<K>) {
    const heap = this.heap;
    let index = heap.length;
    heap.push(entry);
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (heap[parent]!.deadline <= entry.deadline) break;
      heap[index] = heap[parent]!;
      index = parent;
    }
    heap[index] = entry;
  }

  private pop() {
    const heap = this.heap;
    const last = heap.pop();
    if (heap.length === 0 || last === undefined) return;
    heap[0] = last;
    this.siftDown(0);
  }

  private compact() {
    const entries: HeapEntry<K>[] = [];
    for (const [key, deadline] of this.deadlines) {
      entries.push({deadline, key});
    }
    this.heap = entries;
    for (let i = (entries.length >> 1) - 1; i >= 0; i--) {
      this.siftDown(i);
    }
  }

  private siftDown(start: number) {
    const heap = this.heap;
    const len = heap.length;
    const entry = heap[start]!;
    let index = start;
    while (true) {
      const left = (index << 1) + 1;
      if (left >= len) break;
      const right = left + 1;
      let child = left;
      if (right < len && heap[right]!.deadline < heap[left]!.deadline) {
        child = right;
      }
      if (entry.deadline <= heap[child]!.deadline) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = entry;
  }
}

export class CloseConfirmer<K> {
  private closed = new Set<K>();
  private scheduled = false;
  private dumping = false;
  private failures = 0;
  private retryTimer?: NodeJS.Timeout;

  constructor(
    private worker: CloseConfirmWorker,
    private deadlines: DeadlineTracker<K>,
    private publish: () => Promise<void>,
    private dumpTimeoutMs = confirmDumpTimeoutMs,
    private retryDelayMs = confirmRetryDelayMs,
  ) {}

  confirm(key: K) {
    if (!this.deadlines.has(key) || this.worker.closed) return;
    this.closed.add(key);
    this.scheduleImmediate();
  }

  private scheduleImmediate() {
    if (this.scheduled || this.dumping || this.retryTimer || this.worker.closed || this.closed.size === 0) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private scheduleRetry() {
    if (this.retryTimer || this.worker.closed || this.closed.size === 0) return;
    const delayMs = Math.min(confirmRetryMaxDelayMs, this.retryDelayMs * (2 ** Math.min(this.failures - 1, 6)));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.flush();
    }, delayMs).unref();
  }

  private flush() {
    if (this.dumping || this.worker.closed || this.closed.size === 0) return;
    this.dumping = true;
    const closing = [...this.closed];
    this.closed.clear();
    void coalescedWorkerDump(this.worker, this.dumpTimeoutMs).then(
      () => {
        this.dumping = false;
        this.failures = 0;
        if (this.worker.closed) {
          this.closed.clear();
          return;
        }
        for (const key of closing) this.deadlines.delete(key);
        void this.publish().catch(() => {});
        if (this.closed.size > 0) this.scheduleImmediate();
      },
      () => {
        this.dumping = false;
        this.failures++;
        if (this.worker.closed) {
          this.closed.clear();
          return;
        }
        for (const key of closing) {
          if (this.deadlines.has(key)) this.closed.add(key);
        }
        if (this.closed.size > 0) this.scheduleRetry();
      },
    );
  }
}
const tracked = new WeakMap<types.Transport, {
  resources: Map<string, Registration>;
  reserve: <T extends Resource>(deadline: number, create: () => Promise<T>) => Promise<T>;
}>();

export class AuthoritySupervisor {
  private heartbeatThread: Worker;
  private sequence = 0;
  private pending = new Map<number, Reply>();
  private workers = new Set<types.Worker>();
  private failure?: Error;
  private closing = false;
  private exited: Promise<unknown>;

  private constructor(private onFailure?: () => void) {
    const heartbeatTimeoutMs = configuredMs('FLOCK_WATCHDOG_HEARTBEAT_TIMEOUT_MS', defaultHeartbeatTimeoutMs, 1000, 30000);
    this.heartbeatThread = new Worker(resolve(repoRoot, 'scripts/mediasoup-gateway-heartbeat.cjs'), {
      workerData: {
        python: process.env.FLOCK_WATCHDOG_PYTHON ?? 'python3',
        script: resolve(repoRoot, 'scripts/mediasoup-deadline-watchdog.py'),
        cadence: heartbeatMs,
        timeout: heartbeatTimeoutMs,
      },
    });
    this.exited = once(this.heartbeatThread, 'exit').catch(() => {});
    this.heartbeatThread.once('error', error => this.fail(error));
    this.heartbeatThread.once('exit', () => this.fail(new Error('Media authority heartbeat thread exited')));
    this.heartbeatThread.on('message', ({id,error,fatal}) => {
      if (fatal) {
        this.fail(new Error(fatal));
        return;
      }
      const reply = this.pending.get(id);
      this.pending.delete(id);
      if (error) reply?.reject(new Error(error));
      else reply?.resolve();
    });
  }

  static async start(onFailure?: () => void) {
    const supervisor = new AuthoritySupervisor(onFailure);
    const timeout = setTimeout(() => supervisor.fail(new Error('Media authority supervisor startup timed out')), 3000).unref();
    try {
      await new Promise<void>((resolve, reject) => supervisor.pending.set(0, {resolve, reject}));
      return supervisor;
    } catch (error) {
      await supervisor.close();
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  get available() { return !this.failure && !this.closing; }

  private fail(error: Error) {
    if (!this.available) return;
    this.failure = error;
    for (const reply of this.pending.values()) reply.reject(error);
    this.pending.clear();
    this.heartbeatThread.postMessage({close: true});
    for (const worker of this.workers) worker.close();
    this.onFailure?.();
  }

  private request(message: WorkerControlMessage) {
    if (!this.available) return Promise.reject(this.failure ?? expired());
    const id = ++this.sequence;
    const acknowledged = new Promise<void>((resolve, reject) => this.pending.set(id, {resolve, reject}));
    this.heartbeatThread.postMessage({...message, id});
    return acknowledged;
  }

  async add(worker: types.Worker) {
    if (!this.available) throw this.failure ?? expired();
    const pid = worker.pid;
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const started = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[19];
    this.workers.add(worker);
    worker.once('subprocessclose', () => {
      this.workers.delete(worker);
    });
    await this.request({pid, started});

    const deadlines = new DeadlineTracker<TrackedTarget>();
    let first: number | null = null;
    let acknowledged = Promise.resolve();
    const publish = () => {
      const deadline = deadlines.min();
      if (deadline !== first) {
        first = deadline;
        acknowledged = this.request({pid, deadline});
      }
      return acknowledged;
    };
    const configuredCloseMargin = configuredMs('FLOCK_RESOURCE_CLOSE_MARGIN_MS', defaultCloseMarginMs, 75, 5000);
    const adaptiveCloseMargin = (remaining: number) =>
      remaining > 150 ? Math.min(configuredCloseMargin, Math.max(75, Math.floor(remaining * 0.5))) : 75;
    const confirmer = new CloseConfirmer(worker, deadlines, publish);
    const confirmClose = (key: TrackedTarget) => confirmer.confirm(key);

    function watch(resources: Map<string, Registration>, resource: Resource) {
      let timer: NodeJS.Timeout | undefined;
      let cutoff = Infinity;
      resources.set(resource.id, {async arm(deadline) {
        const now = bootMs();
        const closeMargin = adaptiveCloseMargin(deadline - now);
        if (resource.closed || worker.closed || now >= cutoff || deadline - closeMargin <= now) throw expired();
        cutoff = deadline - closeMargin;
        deadlines.set(resource, deadline - stopMarginMs);
        clearTimeout(timer);
        timer = setTimeout(() => {
          try { resource.close(); } catch {}
        }, Math.max(1, cutoff - now)).unref();
        await publish();
        if (resource.closed || worker.closed || bootMs() >= cutoff) throw expired();
      }});
      const observer: {once(event: 'close', handler: () => void): unknown} = resource.observer;
      observer.once('close', () => {
        resources.delete(resource.id);
        clearTimeout(timer);
        confirmClose(resource);
      });
    }

    worker.observer.on('newrouter', router => {
      router.observer.on('newtransport', transport => {
        const resources = new Map<string, Registration>();
        tracked.set(transport, {resources, reserve: async (deadline, create) => {
          const pending = new ReservationToken();
          const now = bootMs();
          const closeMargin = adaptiveCloseMargin(deadline - now);
          const cutoff = deadline - closeMargin;
          if (transport.closed || cutoff <= now) throw expired();
          deadlines.set(pending, deadline - stopMarginMs);
          let resource: Resource | undefined;
          try {
            await publish();
            if (transport.closed || cutoff <= bootMs()) throw expired();
            const created = await create();
            resource = created;
            await armResource(transport, deadline, created.id);
            return created;
          } catch (error) {
            resource?.close();
            throw error;
          } finally {
            confirmClose(pending);
          }
        }});
        watch(resources, transport);
        transport.observer.on('newproducer', producer => watch(resources, producer));
        transport.observer.on('newconsumer', consumer => watch(resources, consumer));
      });
    });
  }

  async close() {
    if (!this.closing) {
      this.closing = true;
      this.heartbeatThread.postMessage({close: true});
    }
    await this.exited;
  }
}

export async function armResource(transport: types.Transport, deadline: number, stream = transport.id) {
  const registration = tracked.get(transport)?.resources.get(stream);
  if (!registration) throw expired();
  await registration.arm(Math.floor(deadline));
}

export async function createAuthorizedStream<T extends Resource>(
  transport: types.Transport, deadline: number, create: () => Promise<T>,
) {
  const registration = tracked.get(transport);
  if (!registration) throw expired();
  return registration.reserve(Math.floor(deadline), create);
}
