import {parentPort, workerData} from 'node:worker_threads';
import {Spool} from './spool.js';
import type {SpoolLimits, SpoolWorkerCall} from './async-spool.js';

if (!parentPort) throw new Error('spool-worker must run as a worker_thread');

// SAFETY: AsyncSpool.spawnWorker supplies validated WorkerInitData in workerData.
const {path, maxPending, limits, recover} = workerData as {
  path: string;
  maxPending: number;
  limits: SpoolLimits;
  recover: boolean;
};

let spool: Spool;
let lastWriteAt: number | null = null;
try {
  spool = new Spool(path, maxPending, limits);
  if (recover) {
    spool.recover();
    lastWriteAt = Date.now();
  }
  parentPort.postMessage({id: 0, ready: true, health: spool.health(), lastWriteAt});
} catch (error) {
  parentPort.postMessage({
    id: 0,
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
}

parentPort.on('message', (msg: SpoolWorkerCall) => {
  try {
    let result: unknown;
    switch (msg.op) {
      case 'observeMany': {
        const [samples, force, promptConnections, changedConnections] = msg.args;
        spool.observeMany(samples, Boolean(force), new Set(promptConnections), new Set(changedConnections));
        if (samples.length) lastWriteAt = Date.now();
        break;
      }
      case 'checkpoint': {
        const changed = spool.checkpoint(msg.args[0]);
        if (changed) lastWriteAt = Date.now();
        break;
      }
      case 'finish':
        spool.finish(String(msg.args[0]));
        lastWriteAt = Date.now();
        break;
      case 'complete':
        spool.complete(msg.args[0]);
        lastWriteAt = Date.now();
        break;
      case 'nextBatch':
        result = spool.nextBatch(msg.args[0]);
        break;
      case 'ackBatch': {
        const [ids, acceptedCount, requestMs, errorCode] = msg.args;
        spool.ackBatch(ids, acceptedCount, requestMs, errorCode);
        if (acceptedCount > 0 || errorCode !== undefined) lastWriteAt = Date.now();
        break;
      }
      case 'retirementCandidates':
        result = spool.retirementCandidates();
        break;
      case 'commitRetirement': {
        const [candidates, retired] = msg.args;
        spool.commitRetirement(candidates, retired);
        if (retired.length) lastWriteAt = Date.now();
        break;
      }
      case 'close':
        spool.close();
        parentPort!.postMessage({id: msg.id, result: true});
        process.exit(0);
        return;
      default:
        throw new Error('Unknown spool op');
    }
    parentPort!.postMessage({id: msg.id, result, health: spool.health(), lastWriteAt});
  } catch (error) {
    parentPort!.postMessage({
      id: msg.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
