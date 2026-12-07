import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import type {types} from 'mediasoup';
import {repoRoot} from '../paths.js';

// /proc/uptime is CLOCK_BOOTTIME rounded down to a centisecond.
export const bootMs = () => Math.round(Number(readFileSync('/proc/uptime','utf8').split(' ')[0])*1000);
const heartbeatMs = 100;
const heartbeatTimeoutMs = 1000;
// Dispatch closes early enough that a loaded gateway's event-loop stalls do not
// reach the supervisor's stop margin and take the whole Worker (ADR 0036).
const closeMarginMs = 500;
const stopMarginMs = 20;
const expired = () => new Error('flock_deadline_expired');

type Resource = types.Transport | types.Producer | types.Consumer;
type Reply = {resolve: () => void; reject: (error: Error) => void};
type Registration = {arm: (deadline: number) => Promise<void>};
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

  private request(message: object) {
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
      // The supervisor also observes Worker exit via the pidfd.
    });
    await this.request({pid, started});

    const deadlines = new Map<object, number>();
    const closed = new Set<object>();
    let first: number | null = null;
    let acknowledged = Promise.resolve();
    let confirming = false;
    const publish = () => {
      let next = Infinity;
      for (const deadline of deadlines.values()) next = Math.min(next, deadline);
      const deadline = Number.isFinite(next) ? next : null;
      if (deadline !== first) {
        first = deadline;
        acknowledged = this.request({pid, deadline});
      }
      return acknowledged;
    };
    function confirmClose(key: object) {
      if (!deadlines.has(key) || worker.closed) return;
      closed.add(key);
      if (confirming) return;
      confirming = true;
      setImmediate(() => {
        confirming = false;
        const closing = [...closed];
        closed.clear();
        // A JS close only queues a native request. A subsequent dump on the
        // same ordered channel confirms the Worker processed those closes.
        void worker.dump().then(() => {
          for (const key of closing) deadlines.delete(key);
          return publish();
        }).catch(() => {});
      });
    }

    function watch(resources: Map<string, Registration>, resource: Resource) {
      let timer: NodeJS.Timeout | undefined;
      let cutoff = Infinity;
      resources.set(resource.id, {async arm(deadline) {
        const now = bootMs();
        if (resource.closed || worker.closed || now >= cutoff || deadline - closeMarginMs <= now) throw expired();
        cutoff = deadline - closeMarginMs;
        deadlines.set(resource, deadline - stopMarginMs);
        clearTimeout(timer);
        timer = setTimeout(() => resource.close(), cutoff - now).unref();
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
          // A Pipe Consumer can forward inside the Worker before create()
          // returns. Cover the in-flight allocation with its own deadline.
          const pending = {};
          const cutoff = deadline - closeMarginMs;
          if (transport.closed || cutoff <= bootMs()) throw expired();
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
