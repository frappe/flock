import { embedded, repoRoot } from '../paths.js';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import * as mediasoup from 'mediasoup';
import {armResource, AuthoritySupervisor} from './supervisor.js';
import type { types } from 'mediasoup';

export {bootMs, coalescedWorkerDump, createAuthorizedStream} from './supervisor.js';
const require = createRequire(import.meta.url);
const library = dirname(require.resolve('mediasoup'));
const { verifyMediasoupBindings }: { verifyMediasoupBindings(directory: string): void } = embedded
  ? require('../../../../scripts/verify-mediasoup-bindings.cjs')
  : require(resolve(repoRoot, 'scripts/verify-mediasoup-bindings.cjs'));
const mediasoupPin: { version: string; worker: Partial<Record<string, { sha256: string }>> } = embedded
  ? require('../../../../scripts/mediasoup-release.json')
  : require(resolve(repoRoot, 'scripts/mediasoup-release.json'));

let verifiedCache: { path: string; fingerprint: string } | undefined;

function statFingerprint(directory: string, workerPath: string): string {
  const parts: string[] = [];
  const push = (label: string, target: string) => {
    const st = statSync(target);
    parts.push(`${label}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`);
  };
  push('worker', workerPath);
  push('pkg', resolve(directory, 'package.json'));
  const libDir = resolve(directory, 'node/lib');
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = resolve(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else push(rel, full);
    }
  };
  walk(libDir, '');
  return createHash('sha256').update(parts.join('\n')).digest('hex');
}

export function verifyNative(): string {
  const directory = embedded
    ? resolve(repoRoot, 'node_modules/mediasoup')
    : resolve(library, '../..');
  const path = process.env.MEDIASOUP_WORKER_BIN
    ? resolve(process.env.MEDIASOUP_WORKER_BIN)
    : resolve(directory, 'worker/out/Release/mediasoup-worker');
  if (verifiedCache && verifiedCache.path === path) {
    try {
      if (statFingerprint(directory, path) === verifiedCache.fingerprint) {
        return path;
      }
    } catch {}
  }
  if (mediasoup.version !== mediasoupPin.version) {
    throw new Error('Install the pinned upstream mediasoup package with scripts/install.sh');
  }
  verifyMediasoupBindings(directory);
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== mediasoupPin.worker[process.arch]?.sha256) {
    throw new Error('Install the verified mediasoup worker with scripts/install.sh');
  }
  verifiedCache = { path, fingerprint: statFingerprint(directory, path) };
  return path;
}

export async function createAuthorityWorker(settings: types.WorkerSettings = {}, supervisor?: AuthoritySupervisor) {
  const workerBin = verifyNative();
  const owner = supervisor ?? await AuthoritySupervisor.start();
  let worker: types.Worker | undefined;
  try {
    if (!owner.available) throw new Error('Media authority supervisor unavailable');
    worker = await mediasoup.createWorker({...settings, workerBin});
    if (!supervisor) worker.once('subprocessclose', () => void owner.close());
    await owner.add(worker);
    return worker;
  } catch (error) {
    worker?.close();
    if (!supervisor) await owner.close();
    throw error;
  }
}

export function deadlines(transport: types.Transport, authority: number, lease: number) {
  return armResource(transport, Math.min(authority, lease));
}

export function streamDeadlines(transport: types.Transport, streamId: string, authority: number, sourceLease: number, destinationLease: number) {
  return armResource(transport, Math.min(authority, sourceLease, destinationLease), streamId);
}

export async function deadlineBatch(updates: Array<()=>Promise<void>>, width=64) {
  const failures:unknown[]=[];
  for(let offset=0;offset<updates.length;offset+=width){
    const results=await Promise.allSettled(updates.slice(offset,offset+width).map(update=>Promise.resolve().then(update)));
    for(const result of results)if(result.status==='rejected')failures.push(result.reason);
  }
  if(failures.length)throw new AggregateError(failures,'Media deadline refresh failed: '+String(failures[0]));
}
