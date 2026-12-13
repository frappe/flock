import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { openStore } from './store.js';

export type WebhookEvent = { id: string; token: string; url: string; headers: Record<string, string>; body: string };
type ResolvedAddress = { address: string; family: number };
type PostWebhookOptions = {
  allowPrivate?: boolean;
  timeoutMs?: number;
  resolve?: (host: string) => Promise<ResolvedAddress[]>;
};

function defaultAllowPrivate(): boolean {
  if (process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE === '1') return true;
  return !(
    process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE === '0' ||
    process.env.FLOCK_WEBHOOK_BLOCK_PRIVATE === '1' ||
    process.env.NODE_ENV === 'production'
  );
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith('0'))) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

function isBlockedIpv4([a, b, c]: [number, number, number, number], allowPrivate: boolean): boolean {
  if (a === 0 || (a === 169 && b === 254) || a >= 224) return true;
  if (allowPrivate) return false;
  return (
    a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function parseIpv6(ip: string): number[] | null {
  const clean = ip.split('%')[0]!.toLowerCase();
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':'), out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };
  const left = parseSide(halves[0]!), right = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!left || !right) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  return missing >= 1 ? [...left, ...Array.from({ length: missing }, () => 0), ...right] : null;
}

function embeddedIpv4(g: number[]): [number, number, number, number] | null {
  const pair = (hi: number, lo: number): [number, number, number, number] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zero2to5 = g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) return pair(g[6]!, g[7]!);
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return pair(g[6]!, g[7]!);
  if (g[0] === 0 && g[1] === 0 && zero2to5 && (g[6] !== 0 || g[7]! > 1)) return pair(g[6]!, g[7]!);
  if (g[0] === 0x0064 && g[1] === 0xff9b && (zero2to5 || g[2] === 1)) return pair(g[6]!, g[7]!);
  if (g[0] === 0x2002) return pair(g[1]!, g[2]!);
  if (g[0] === 0x2001 && g[1] === 0) return pair(g[6]! ^ 0xffff, g[7]! ^ 0xffff);
  return null;
}

export function isBlockedWebhookIp(ip: string, allowPrivate: boolean): boolean {
  const trimmed = ip.trim();
  const v4 = parseIpv4(trimmed);
  if (v4) return isBlockedIpv4(v4, allowPrivate);
  const g = parseIpv6(trimmed);
  if (!g) return true;
  if (g.every(v => v === 0) || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00) return true;
  const emb = embeddedIpv4(g);
  if (emb && isBlockedIpv4(emb, allowPrivate)) return true;
  if (allowPrivate) return false;
  return (
    (g.slice(0, 7).every(v => v === 0) && g[7] === 1) ||
    (g[0]! & 0xfe00) === 0xfc00 ||
    (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 1) ||
    (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0db8 || (g[1] === 2 && g[2] === 0) || (g[1]! & 0xfff0) === 0x0010 || (g[1]! & 0xfff0) === 0x0020))
  );
}

async function resolveWithTimeout(resolveFn: (host: string) => Promise<ResolvedAddress[]>, host: string, ms: number): Promise<ResolvedAddress[]> {
  if (ms <= 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      resolveFn(host).catch(() => []),
      new Promise<ResolvedAddress[]>(resolve => { timer = setTimeout(() => resolve([]), ms).unref(); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function postWebhook(event: WebhookEvent, opts?: PostWebhookOptions): Promise<boolean> {
  let url: URL;
  try { url = new URL(event.url); } catch { return false; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) return false;
  const allowPrivate = opts?.allowPrivate ?? defaultAllowPrivate();
  const deadline = performance.now() + (opts?.timeoutMs ?? 3000);
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const literalFamily = isIP(host);
  const resolveFn = opts?.resolve ?? (h => lookup(h, { all: true }));
  const resolved = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await resolveWithTimeout(resolveFn, host, Math.floor(deadline - performance.now()));
  if (!resolved.length) return false;
  if (resolved.some(e => isBlockedWebhookIp(e.address, allowPrivate))) {
    console.warn(JSON.stringify({ event: 'webhook_blocked', id: event.id, host, addresses: resolved.map(e => e.address) }));
    return false;
  }
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) return false;
  const pinnedLookup: LookupFunction = (_h, options, cb) =>
    options.all
      ? cb(null, resolved.map(e => ({ address: e.address, family: e.family })))
      : cb(null, resolved[0]!.address, resolved[0]!.family);
  const body = Buffer.from(event.body, 'utf8');
  const baseOpts = {
    protocol: url.protocol, hostname: host, port: url.port || undefined, path: `${url.pathname}${url.search}`,
    method: 'POST', headers: { ...event.headers, 'content-length': String(body.byteLength) },
    lookup: pinnedLookup, signal: AbortSignal.timeout(remainingMs),
  };
  return await new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    const onResponse = (res: { statusCode?: number; resume: () => void }) => {
      const status = res.statusCode ?? 0;
      res.resume();
      finish(status >= 200 && status < 300);
    };
    try {
      const req = url.protocol === 'https:'
        ? httpsRequest({ ...baseOpts, servername: literalFamily === 0 ? host : undefined }, onResponse)
        : httpRequest(baseOpts, onResponse);
      req.on('error', () => finish(false));
      req.end(body);
    } catch { finish(false); }
  });
}

export function deliverWebhooks(
  store: Pick<ReturnType<typeof openStore>, 'call'>,
  opts?: { busyMs?: number; idleMs?: number; housekeepingMs?: number },
) {
  const busyMs = opts?.busyMs ?? 250, idleMs = opts?.idleMs ?? 500, housekeepingMs = opts?.housekeepingMs ?? 1000;
  let stopped = false, flight: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, lastHousekeeping = 0;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped && !flight) flight = tick().finally(() => { flight = undefined; });
    }, ms).unref();
  };
  const tick = async () => {
    let nextDelay = idleMs;
    try {
      const now = Date.now(), housekeeping = lastHousekeeping === 0 || now - lastHousekeeping >= housekeepingMs;
      const { events } = await store.call<{ events: WebhookEvent[] }>('webhook-claim', { housekeeping });
      if (housekeeping) lastHousekeeping = now;
      if (events.length) nextDelay = busyMs;
      await Promise.allSettled(events.map(async e => {
        const ok = await postWebhook(e);
        await store.call('webhook-ack', { id: e.id, token: e.token, ok });
      }));
    } catch {}
    schedule(nextDelay);
  };
  schedule(busyMs);
  return async () => { stopped = true; clearTimeout(timer); timer = undefined; await flight; };
}
