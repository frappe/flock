import { lookup, Resolver } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isBlockedEndpointIp, pinnedEndpointLookup } from '@flock/processing-protocol';
import type { openStore } from './store.js';

export type WebhookEvent = { id: string; token: string; url: string; headers: Record<string, string>; body: string };
type ResolvedAddress = { address: string; family: number };
type PostWebhookOptions = { allowPrivate?: boolean; timeoutMs?: number; resolve?: (host: string) => Promise<ResolvedAddress[]> };

const defaultAllowPrivate = (): boolean => process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE === '1';
export const isBlockedWebhookIp = isBlockedEndpointIp;

async function resolveWithTimeout(resolveFn: (host: string) => Promise<ResolvedAddress[]>, host: string, ms: number): Promise<ResolvedAddress[]> {
  if (ms <= 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([resolveFn(host).catch(() => []), new Promise<ResolvedAddress[]>(r => { timer = setTimeout(() => r([]), ms).unref(); })]); }
  finally { clearTimeout(timer); }
}

async function resolveDnsCancellable(host: string, allowPrivate: boolean, ms: number): Promise<ResolvedAddress[]> {
  if (ms <= 0) return [];
  if (allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) return resolveWithTimeout(h => lookup(h, { all: true }), host, ms);
  const resolver = new Resolver({ timeout: Math.min(ms, 2000), tries: 1 });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const query = Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]).then(([v4, v6]) => [
      ...(v4.status === 'fulfilled' ? v4.value.map(address => ({ address, family: 4 })) : []),
      ...(v6.status === 'fulfilled' ? v6.value.map(address => ({ address, family: 6 })) : []),
    ]);
    return await Promise.race([query, new Promise<ResolvedAddress[]>(r => { timer = setTimeout(() => { resolver.cancel(); r([]); }, ms).unref(); })]);
  } finally { clearTimeout(timer); }
}

export async function postWebhook(event: WebhookEvent, opts?: PostWebhookOptions): Promise<boolean> {
  let url: URL;
  try { url = new URL(event.url); } catch { return false; }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname || url.username || url.password) return false;
  const allowPrivate = opts?.allowPrivate ?? defaultAllowPrivate(), deadline = performance.now() + (opts?.timeoutMs ?? 3000);
  const host = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
  const literalFamily = isIP(host);
  const resolved = literalFamily
    ? [{ address: host, family: literalFamily }]
    : opts?.resolve
      ? await resolveWithTimeout(opts.resolve, host, Math.floor(deadline - performance.now()))
      : await resolveDnsCancellable(host, allowPrivate, Math.floor(deadline - performance.now()));
  if (!resolved.length) return false;
  if (resolved.some(e => isBlockedWebhookIp(e.address, allowPrivate))) {
    console.warn(JSON.stringify({ event: 'webhook_blocked', id: event.id, host, addresses: resolved.map(e => e.address) }));
    return false;
  }
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) return false;
  const pinnedLookup = pinnedEndpointLookup(resolved);
  const body = Buffer.from(event.body, 'utf8');
  const baseOpts = { protocol: url.protocol, hostname: host, port: url.port || undefined, path: `${url.pathname}${url.search}`, method: 'POST', headers: { ...event.headers, 'content-length': String(body.byteLength) }, lookup: pinnedLookup, signal: AbortSignal.timeout(remainingMs) };
  return await new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    const onRes = (res: { statusCode?: number; destroy: () => void }) => { const ok = (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300; res.destroy(); finish(ok); };
    try {
      const req = url.protocol === 'https:' ? httpsRequest({ ...baseOpts, servername: literalFamily === 0 ? host : undefined }, onRes) : httpRequest(baseOpts, onRes);
      req.on('error', () => finish(false)); req.end(body);
    } catch { finish(false); }
  });
}

export function deliverWebhooks(store: Pick<ReturnType<typeof openStore>, 'call'>, opts?: { busyMs?: number; idleMs?: number; housekeepingMs?: number }) {
  const busyMs = opts?.busyMs ?? 250, idleMs = opts?.idleMs ?? 500, housekeepingMs = opts?.housekeepingMs ?? 1000;
  let stopped = false, flight: Promise<void> | undefined, timer: ReturnType<typeof setTimeout> | undefined, lastHousekeeping = 0;
  const schedule = (ms: number) => {
    if (!stopped) timer = setTimeout(() => { timer = undefined; if (!stopped && !flight) flight = tick().finally(() => { flight = undefined; }); }, ms).unref();
  };
  const tick = async () => {
    let nextDelay = idleMs;
    try {
      const now = Date.now(), housekeeping = lastHousekeeping === 0 || now - lastHousekeeping >= housekeepingMs;
      const { events } = await store.call<{ events: WebhookEvent[] }>('webhook-claim', { housekeeping });
      if (housekeeping) lastHousekeeping = now;
      if (events.length) nextDelay = busyMs;
      await Promise.allSettled(events.map(async e => { await store.call('webhook-ack', { id: e.id, token: e.token, ok: await postWebhook(e) }); }));
    } catch {}
    schedule(nextDelay);
  };
  schedule(busyMs);
  return async () => { stopped = true; clearTimeout(timer); timer = undefined; await flight; };
}
