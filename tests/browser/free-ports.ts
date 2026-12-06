import {createServer} from 'node:net';
import {createSocket} from 'node:dgram';

// Every Playwright worker owns a disjoint range so concurrent files (or
// intra-file parallel tests) can never allocate the same port. The ranges stay
// below 20000 because the execution pool rejects worker bases in
// 20000-32000 (and 50090-50478), and they avoid the ephemeral range. FIRST
// starts above the whole 6000-6063 X11 range, which Chromium's restricted-port
// list can refuse to connect to.
const BLOCK = 1200;
const BLOCKS = 11;
const FIRST = 6100;
const worker = Number(process.env.TEST_PARALLEL_INDEX ?? 0);
if (Number.isFinite(worker) && worker >= BLOCKS)
  throw new Error(`Playwright worker ${worker} exceeds the ${BLOCKS} disjoint port ranges`);
const index = Number.isFinite(worker) ? Math.abs(Math.trunc(worker)) : 0;
let cursor = FIRST + index * BLOCK;
const limit = cursor + BLOCK;

async function tcpFree(port: number) {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({port, host: '0.0.0.0', exclusive: true}, () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve())).catch(() => {});
  }
}

async function udpFree(port: number) {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind({port, address: '0.0.0.0', exclusive: true}, () => resolve());
    });
    return true;
  } catch {
    return false;
  } finally {
    socket.close();
  }
}

// WHATWG fetch refuses to connect to these "bad ports", so a fixture that later
// fetches its own origin must never be handed one. FIRST sits above the X11
// 6000-6063 range, so only the higher entries can ever appear in our blocks.
const badFetchPorts = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

async function available(port: number) {
  // Shared dev-stack listeners and the execution pool's reserved ranges must
  // never be handed out to an isolated fixture.
  if (port >= 20000 && port <= 32000) return false;
  if (port >= 50090 && port <= 50478) return false;
  if (badFetchPorts.has(port)) return false;
  if ([3308, 3478, 5349, 7880, 7881, 7892, 7893, 8002, 8003, 8020, 11002, 13002].includes(port)) return false;
  return (await tcpFree(port)) && (await udpFree(port));
}

// Allocation is serialized inside the worker process. Tests in one worker run
// one at a time, but keeping the mutex makes Promise.all setup safe too.
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.then(() => {}, () => {});
  return next;
}

async function take(count: number) {
  for (;;) {
    if (cursor + count > limit)
      throw new Error(`Wire-port block exhausted for Playwright worker ${index}; widen tests/browser/free-ports.ts`);
    const candidate = cursor;
    cursor += count;
    let free = true;
    for (let port = candidate; port < candidate + count; port++) {
      if (!(await available(port))) {
        free = false;
        break;
      }
    }
    if (free) return candidate;
  }
}

/** One TCP port that is also free for UDP, for isolated gateway listeners. */
export function freePort() {
  return serialize(() => take(1));
}

/** A contiguous base for mediasoup fixture Workers (one UDP port per Worker). */
export function freeRtcBase(count = 1) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 32)
    throw new Error('RTC port count must be an integer from 1 to 32');
  return serialize(() => take(count));
}
