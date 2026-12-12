import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { openStore } from './store.js';

export type WebhookEvent = { id: string; token: string; url: string; headers: Record<string, string>; body: string };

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

function isBlockedIpv4([a, b]: [number, number, number, number], allowPrivate: boolean): boolean {
  if (a === 0 || (a === 169 && b === 254) || a >= 224) return true;
  if (allowPrivate) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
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

export function isBlockedWebhookIp(ip: string, allowPrivate: boolean): boolean {
  const trimmed = ip.trim();
  const v4 = parseIpv4(trimmed);
  if (v4) return isBlockedIpv4(v4, allowPrivate);
  const g = parseIpv6(trimmed);
  if (!g) return true;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff)
    return isBlockedIpv4([g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff], allowPrivate);
  if (g.every(v => v === 0) || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00) return true;
  if (allowPrivate) return false;
  return (g.slice(0, 7).every(v => v === 0) && g[7] === 1) || (g[0]! & 0xfe00) === 0xfc00;
}

export async function postWebhook(event: WebhookEvent, opts?: { allowPrivate?: boolean; timeoutMs?: number }): Promise<boolean> {
  let url: URL;
  try { url = new URL(event.url); } catch { return false; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) return false;
  const allowPrivate = opts?.allowPrivate ?? defaultAllowPrivate();
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const literalFamily = isIP(host);
  let resolved: Array<{ address: string; family: number }>;
  try { resolved = literalFamily ? [{ address: host, family: literalFamily }] : await lookup(host, { all: true }); }
  catch { return false; }
  if (!resolved.length || resolved.some(e => isBlockedWebhookIp(e.address, allowPrivate))) {
    console.warn(JSON.stringify({ event: 'webhook_blocked', id: event.id, host, addresses: resolved.map(e => e.address) }));
    return false;
  }
  const target = resolved[0]!;
  const pinnedLookup: LookupFunction = (_h, options, cb) =>
    options.all ? cb(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family);
  const body = Buffer.from(event.body, 'utf8');
  const baseOpts = {
    protocol: url.protocol, hostname: host, port: url.port || undefined, path: `${url.pathname}${url.search}`,
    method: 'POST', headers: { ...event.headers, 'content-length': String(body.byteLength) },
    lookup: pinnedLookup, signal: AbortSignal.timeout(opts?.timeoutMs ?? 3000),
  };
  return await new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    const onResponse = (res: { statusCode?: number; resume: () => void }) => {
      const status = res.statusCode ?? 0;
      res.resume();
      finish(status >= 200 && status < 300);
    };
    const req = url.protocol === 'https:'
      ? httpsRequest({ ...baseOpts, servername: literalFamily === 0 ? host : undefined }, onResponse)
      : httpRequest(baseOpts, onResponse);
    req.on('error', () => finish(false));
    req.end(body);
  });
}

export function deliverWebhooks(store: Pick<ReturnType<typeof openStore>, 'call'>) {
  let stopped = false, flight: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, lastHousekeeping = 0;
  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!stopped && !flight) flight = tick().finally(() => { flight = undefined; });
    }, ms).unref();
  };
  const tick = async () => {
    let nextDelay = 500;
    try {
      const now = Date.now(), housekeeping = lastHousekeeping === 0 || now - lastHousekeeping >= 1000;
      const { events } = await store.call<{ events: WebhookEvent[] }>('webhook-claim', { housekeeping });
      if (housekeeping) lastHousekeeping = now;
      if (events.length) nextDelay = 250;
      await Promise.all(events.map(async e => {
        const ok = await postWebhook(e);
        await store.call('webhook-ack', { id: e.id, token: e.token, ok });
      }));
    } catch {}
    schedule(nextDelay);
  };
  schedule(250);
  return async () => { stopped = true; clearTimeout(timer); timer = undefined; await flight; };
}
