import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, readFileSync} from 'node:fs';
import {createServer, request as httpRequest, type Server} from 'node:http';
import {WebSocket} from 'ws';
import type {Page} from '@playwright/test';

export const MEDIA_BROWSER_ARGS = [
  '--use-fake-device-for-media-stream',
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
];

export function readSecret(path = '.dev/data/backend-alpha.json'): string {
  return JSON.parse(readFileSync(path, 'utf8')).secret;
}

export async function startGrantProxy(gateway: string, secret: string): Promise<{server: Server; url: string}> {
  const gatewayUrl = new URL(gateway);
  const server = createServer(async (req, res) => {
    if (req.socket.remoteAddress !== '127.0.0.1') {
      res.writeHead(403).end();
      return;
    }
    try {
      if (req.url === '/grant') {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 8192) throw Error('request too large');
        }
        const response = await fetch(`${gateway}/v1/grants`, {
          method: 'POST',
          headers: {authorization: `Bearer ${secret}`},
          body,
        });
        res.writeHead(response.status, {'content-type': 'application/json'}).end(await response.text());
      } else {
        res.writeHead(404).end();
      }
    } catch {
      res.writeHead(500).end('grant unavailable');
    }
  });
  server.on('upgrade', (req, socket, head) => {
    if (req.socket.remoteAddress !== '127.0.0.1') {
      socket.destroy();
      return;
    }
    const upstream = httpRequest({
      host: gatewayUrl.hostname,
      port: Number(gatewayUrl.port || 80),
      path: '/signal',
      headers: req.headers,
    });
    upstream.on('upgrade', (response, stream, data) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          Object.entries(response.headers)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : (v ?? '')}\r\n`)
            .join('') +
          '\r\n',
      );
      if (data.length) socket.write(data);
      if (head.length) stream.write(head);
      socket.pipe(stream);
      stream.pipe(socket);
      socket.on('error', () => stream.destroy());
      stream.on('error', () => socket.destroy());
    });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {server, url: `http://127.0.0.1:${addr.port}`};
}

export async function mint(gateway: string, secret: string, room: string, subject: string, extra: {actions?: string[]} = {}) {
  const res = await fetch(`${gateway}/v1/grants`, {
    method: 'POST',
    headers: {authorization: `Bearer ${secret}`},
    body: JSON.stringify({room, subject, ...extra}),
  });
  if (!res.ok) throw new Error(`mint failed (${res.status}): ${await res.text()}`);
  return res.json();
}

export type SignalPeer = {
  ws: WebSocket;
  request: (method: string, data?: unknown, opId?: string) => Promise<any>;
  close: () => void;
};

export async function connectSignaling(signalUrl: string, timeoutMs = 10_000, dataKey = 'data'): Promise<SignalPeer> {
  const ws = new WebSocket(signalUrl);
  const waiters = new Map<number, (m: any) => void>();
  let seq = 0;
  ws.on('message', raw => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString('utf8')
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString('utf8')
        : Buffer.from(raw).toString('utf8');
    const m = JSON.parse(text);
    if (m.id !== undefined && waiters.has(m.id)) {
      const done = waiters.get(m.id)!;
      waiters.delete(m.id);
      done(m);
    }
  });
  ws.on('error', () => {});
  await once(ws, 'open');
  const request = (method: string, data: unknown = {}, opId?: string) =>
    new Promise<any>((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`${method} timeout`));
      }, timeoutMs);
      waiters.set(id, msg => {
        clearTimeout(timer);
        resolve(msg);
      });
      ws.send(JSON.stringify(opId ? {id, method, opId, [dataKey]: data} : {id, method, [dataKey]: data}));
    });
  return {
    ws,
    request,
    close: () => {
      try {
        ws.close();
      } catch {}
    },
  };
}

export type ChildFarm = {
  children: ChildProcess[];
  output: Map<ChildProcess, string>;
  spawn(program: string, args: string[]): ChildProcess;
  waitFor(proc: ChildProcess, needle: string, timeoutMs?: number): Promise<void>;
  stop(procs: ChildProcess[]): Promise<void>;
  stopAll(): Promise<void>;
};

export function createChildFarm(): ChildFarm {
  const children: ChildProcess[] = [];
  const output = new Map<ChildProcess, string>();
  const stop = async (procs: ChildProcess[]) => {
    for (const proc of procs) {
      try {
        proc.kill('SIGTERM');
      } catch {}
    }
    await Promise.all(
      procs.map(
        proc =>
          new Promise<void>(resolve => {
            if (proc.exitCode !== null) return resolve();
            const t = setTimeout(() => {
              try {
                proc.kill('SIGKILL');
              } catch {}
              resolve();
            }, 3000);
            proc.once('exit', () => {
              clearTimeout(t);
              resolve();
            });
          }),
      ),
    );
    for (const proc of procs) output.delete(proc);
  };
  return {
    children,
    output,
    spawn(program, args) {
      const proc = spawn(program, args, {stdio: ['ignore', 'pipe', 'pipe']});
      children.push(proc);
      output.set(proc, '');
      proc.stdout?.on('data', d => output.set(proc, (output.get(proc) ?? '') + d));
      proc.stderr?.on('data', d => output.set(proc, (output.get(proc) ?? '') + d));
      return proc;
    },
    async waitFor(proc, needle, timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if ((output.get(proc) ?? '').includes(needle)) return;
        if (proc.exitCode !== null) {
          throw new Error(`Child exited (${proc.exitCode}) before ${needle}:\n${output.get(proc)}`);
        }
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error(`Timed out waiting for ${needle}:\n${output.get(proc)}`);
    },
    stop,
    stopAll: () => stop(children),
  };
}

export async function scrapeProcessRssBytes(gateway: string): Promise<number> {
  const res = await fetch(`${gateway}/metrics`);
  assert.equal(res.status, 200, `/metrics returned ${res.status}`);
  const text = await res.text();
  const m = text.match(/^flock_process_resident_memory_bytes (\d+)/m);
  return m ? Number(m[1]) : 0;
}

export type GatewayMemory = {rssBytes: number; heapUsedBytes: number | null};

export async function openGatewayMemory(gateway: string) {
  const local = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(gateway) && existsSync('.dev/server.pid');
  const pid = Number(process.env.SOAK_GATEWAY_PID ?? (local ? readFileSync('.dev/server.pid', 'utf8') : 'NaN'));
  const raw = async (): Promise<GatewayMemory> => ({rssBytes: await scrapeProcessRssBytes(gateway), heapUsedBytes: null});
  if (!(pid > 0)) return {read: raw, close: async () => {}};
  process.kill(pid, 'SIGUSR1');
  let target: string | undefined;
  for (let attempt = 0; attempt < 50 && !target; attempt++) {
    await new Promise(r => setTimeout(r, 100));
    // SAFETY: the Node inspector /json/list endpoint returns an array of targets with webSocketDebuggerUrl.
    target = await fetch('http://127.0.0.1:9229/json/list').then(r => r.json() as Promise<{webSocketDebuggerUrl: string}[]>).then(t => t[0]?.webSocketDebuggerUrl, () => undefined);
  }
  if (!target) throw new Error(`Gateway ${pid} did not open an inspector`);
  const cdp = await connectSignaling(target, 10_000, 'params');
  const evaluate = async (expression: string) => (await cdp.request('Runtime.evaluate', {expression, returnByValue: true})).result?.result?.value;
  const close = async () => {
    cdp.ws.send(JSON.stringify({id: 0, method: 'Runtime.evaluate', params: {expression: "setImmediate(() => process.getBuiltinModule('node:inspector').close())"}}));
    await new Promise(r => setTimeout(r, 100));
    cdp.close();
  };
  if ((await evaluate('process.pid')) !== pid) {
    cdp.close();
    throw new Error(`Inspector on 9229 does not belong to gateway ${pid}`);
  }
  process.once('uncaughtException', error => void close().finally(() => {
    console.error(error);
    process.exit(1);
  }));
  return {
    async read(): Promise<GatewayMemory> {
      await cdp.request('HeapProfiler.collectGarbage');
      const usage = await evaluate('process.memoryUsage()');
      return {rssBytes: usage.rss, heapUsedBytes: usage.heapUsed};
    },
    close,
  };
}

export function readWorkerRssBytes(pids: number[]): number {
  let totalKiB = 0;
  for (const pid of pids) {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      if (m) totalKiB += Number(m[1]);
    } catch {}
  }
  return totalKiB * 1024;
}

export function linearSlopeMbPerMin(samples: {tMs: number; bytes: number}[]): number {
  if (samples.length < 3) return 0;
  const t0 = samples[0].tMs;
  const xs = samples.map(s => (s.tMs - t0) / 60_000);
  const ys = samples.map(s => s.bytes / 1024 / 1024);
  const n = xs.length;
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  return den > 0 ? Math.round((num / den) * 100) / 100 : 0;
}

export async function joinBrowserMediaPeer(page: Page, url: string, room: string, subject: string) {
  await page.goto(url);
  await page.locator('#room').fill(room);
  await page.locator('#subject').fill(subject);
  await page.locator('#join').click();
  await page.waitForFunction(() => document.querySelector('#status')?.textContent === 'joined', {timeout: 15_000});
  await page.locator('#camera').click();
  await page.locator('#mic').click();
}

export type InboundRow = {consumerId?: unknown; statsId?: unknown; producerId?: unknown; kind?: unknown; framesDecoded?: unknown; packetsReceived?: unknown; totalAudioEnergy?: unknown; active?: unknown};

export async function readInboundStats(page: Page): Promise<InboundRow[]> {
  return page.evaluate(async () => {
    const client = 'finch' in window ? window.finch : undefined;
    if (typeof client !== 'object' || client === null || !('inboundStats' in client) || typeof client.inboundStats !== 'function') return [];
    const rows: unknown = await client.inboundStats();
    return Array.isArray(rows) ? rows : [];
  }).catch(() => []);
}

export async function waitForVideoDecode(pages: Page[], timeoutMs: number) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await new Promise(r => setTimeout(r, 250))) {
    let decoding = 0;
    for (const p of pages) if ((await readInboundStats(p)).some(s => s.kind === 'video' && typeof s.framesDecoded === 'number' && s.framesDecoded > 0)) decoding++;
    if (decoding === pages.length) return;
  }
}

export async function leaveBrowserPeers(pages: Page[]) {
  for (const p of pages) {
    await p.evaluate(async () => {
      const client = 'finch' in window ? window.finch : undefined;
      if (typeof client === 'object' && client !== null && 'leave' in client && typeof client.leave === 'function') await client.leave();
    }).catch(() => {});
  }
}

export async function waitForDrain(gateway: string, baselineResources: number) {
  let health: any;
  let leaked = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 20 && !(leaked <= baselineResources && (health?.pipes?.references ?? 0) === 0); i++) {
    await new Promise(r => setTimeout(r, 500));
    health = await (await fetch(`${gateway}/health`)).json();
    leaked = health.workers.reduce((n: number, w: any) => n + (w.transports ?? 0) + (w.consumers ?? 0) + (w.producers ?? 0), 0);
  }
  await new Promise(r => setTimeout(r, 10_500));
  return {health: await (await fetch(`${gateway}/health`)).json(), leaked};
}

export type PionInput = {q: string; h: string; f: string; screen: string; audio: string};

export async function spawnPionWave(farm: ChildFarm, url: string, room: string, input: PionInput, publishers: number, receivers: number, prefix: string, hold: string) {
  const pub = farm.spawn('.dev/scale-batch-6/publishers', ['-url', url, '-room', room, '-n', String(publishers), '-screen-publishers', '0', '-q', input.q, '-h', input.h, '-f', input.f, '-screen', input.screen, '-audio', input.audio, '-hold', hold]);
  await farm.waitFor(pub, `"publishersReady":${publishers}`, 30_000);
  farm.spawn('.dev/scale-batch-2/receivers', ['-url', url, '-room', room, '-subject-prefix', prefix, '-n', String(receivers), '-burst', '8', '-warmup', '2s', '-hold', hold, '-camera-layer', '0', '-visible-limit', '8']);
}
