import {parentPort, workerData} from 'node:worker_threads';
import {Spool} from './spool.js';
import type {SpoolLimits} from './async-spool.js';

if (!parentPort) throw new Error('spool-worker must run as a worker_thread');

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

parentPort.on('message', (msg: {id: number; op: string; args: unknown[]}) => {
  try {
    let result: unknown;
    switch (msg.op) {
      case 'observeMany': {
        const samples = msg.args[0] as Record<string, unknown>[];
        spool.observeMany(
          samples,
          Boolean(msg.args[1]),
          new Set((msg.args[2] as string[] | undefined) ?? []),
        );
        if (samples.length) lastWriteAt = Date.now();
        break;
      }
      case 'checkpoint': {
        const changed = spool.checkpoint();
        if (changed) lastWriteAt = Date.now();
        break;
      }
      case 'finish':
        spool.finish(String(msg.args[0]));
        lastWriteAt = Date.now();
        break;
      case 'complete':
        spool.complete(msg.args[0] as Record<string, unknown>);
        lastWriteAt = Date.now();
        break;
      case 'nextBatch':
        result = spool.nextBatch(msg.args[0] as number | undefined);
        break;
      case 'ackBatch': {
        const acceptedCount = msg.args[1] as number;
        const errorCode = msg.args[3] as string | undefined;
        spool.ackBatch(
          msg.args[0] as number[],
          acceptedCount,
          msg.args[2] as number,
          errorCode,
        );
        if (acceptedCount > 0 || errorCode !== undefined) lastWriteAt = Date.now();
        break;
      }
      case 'retirementCandidates':
        result = spool.retirementCandidates();
        break;
      case 'commitRetirement': {
        const retired = msg.args[1] as {identity: string; sequence: string}[];
        spool.commitRetirement(
          msg.args[0] as {identity: string; sequence: string}[],
          retired,
        );
        if (retired.length) lastWriteAt = Date.now();
        break;
      }
      case 'close':
        spool.close();
        parentPort!.postMessage({id: msg.id, result: true});
        process.exit(0);
        return;
      default:
        throw new Error(`Unknown spool op: ${msg.op}`);
    }
    parentPort!.postMessage({id: msg.id, result, health: spool.health(), lastWriteAt});
  } catch (error) {
    parentPort!.postMessage({
      id: msg.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
