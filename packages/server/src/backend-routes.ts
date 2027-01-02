import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readlink, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { generateRouterRtpCapabilities } from 'mediasoup/ortc';
import { AuthError } from './auth.js';
import { acceptsGzip } from './http-encoding.js';
import { routerCodecs } from './execution.js';
import { repoRoot } from './paths.js';
import type { openStore } from './store.js';

type Store = Pick<ReturnType<typeof openStore>, 'call'>;
type Artifact = { attempt: string; bytes: number; state: string; duration_ms: number };

const BACKEND_POSTS = new Map([
  ['/v1/grants', 'issue-grant'],
  ['/v1/webhooks', 'webhook-configure'],
  ['/v1/rooms/ensure', 'ensure-room'],
  ['/v1/rooms/policy', 'room-policy'],
  ['/v1/rooms/manage', 'room-manage'],
  ['/v1/sessions/ensure', 'ensure-session'],
  ['/v1/sessions/get', 'get-session'],
  ['/v1/sessions/end', 'end-session'],
  ['/v1/moderation', 'moderate'],
]);

export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  return (Array.isArray(header) ? header.join(",") : header).split(",").some((p) => { const t = p.trim(); return t === "*" || t === etag || t === `W/${etag}`; });
}

async function readJson(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.byteLength;
    if (total > limit) throw new AuthError('invalid_request', 'Body too large');
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

const SAFE_RECORDING_HEX = /^[a-f0-9]{16,64}$/;

async function sendRecording(res: ServerResponse, capture: string, artifact: Artifact) {
  if (!SAFE_RECORDING_HEX.test(capture) || !SAFE_RECORDING_HEX.test(artifact.attempt)) {
    throw new AuthError('invalid_request', 'Invalid recording identifier');
  }
  const root = await realpath(resolve(process.env.FLOCK_RECORDINGS_DIR ?? resolve(process.env.FLOCK_DATA_DIR ?? resolve(repoRoot, '.dev/data'), 'recordings')));
  const filename = artifact.attempt + '.mp4';
  const expectedPath = join(root, capture, filename);
  const rel = relative(root, expectedPath);
  if (!rel || rel.startsWith('..') || rel.includes('..')) {
    throw new AuthError('invalid_request', 'Invalid recording path');
  }
  const handle = await open(expectedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new AuthError('not_found', 'Recording artifact invalid');
    }
    const resolvedFdPath = await readlink(`/proc/self/fd/${handle.fd}`);
    if (resolvedFdPath !== expectedPath) {
      throw new AuthError('not_found', 'Recording path invalid');
    }
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  const stream = handle.createReadStream();
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', 'attachment; filename="Recording.mp4"');
  res.setHeader('Content-Length', artifact.bytes);
  res.setHeader('X-Flock-Recording-State', artifact.state);
  res.setHeader('X-Flock-Recording-Duration-Ms', artifact.duration_ms);
  await pipeline(stream, res).catch(() => {});
}

function sendTagged(req: IncomingMessage, res: ServerResponse, body: string | Buffer, etag: string, encoding?: string) {
  res.setHeader('ETag', etag);
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }
  if (encoding) res.setHeader('Content-Encoding', encoding);
  res.end(body);
}

const etagOf = (body: string, suffix = '') => `"${createHash('sha256').update(body).digest('base64url')}${suffix}"`;

let capabilities: { body: string; etag: string; compressed: Buffer; compressedEtag: string } | undefined;
export function serveCapabilities(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' || req.url !== '/v1/rtp-capabilities') return false;
  if (!capabilities) {
    const body = JSON.stringify(generateRouterRtpCapabilities(routerCodecs));
    capabilities = { body, etag: etagOf(body), compressed: gzipSync(body, { level: 9 }), compressedEtag: etagOf(body, '-gzip') };
  }
  res.setHeader('Cache-Control', 'public, max-age=3600').setHeader('Vary', 'Accept-Encoding');
  if (acceptsGzip(req.headers['accept-encoding'])) sendTagged(req, res, capabilities.compressed, capabilities.compressedEtag, 'gzip');
  else sendTagged(req, res, capabilities.body, capabilities.etag);
  return true;
}

const CONTROL_HEALTH_TTL_MS = 5000;
const CONTROL_HEALTH_TIMEOUT_MS = 8000;

function controlHealth(store: Store) {
  let checked: { result: Promise<boolean>; until: number } | undefined;
  async function check() {
    const stop = new AbortController();
    try {
      const answer = store.call<{ status?: string }>('health', {}).then(({ status }) => status === 'ok', () => false);
      return await Promise.race([answer, delay(CONTROL_HEALTH_TIMEOUT_MS, false, { signal: stop.signal })]);
    } finally {
      stop.abort();
    }
  }
  return () => {
    if (!checked || performance.now() >= checked.until) {
      const current = { result: check(), until: Infinity };
      checked = current;
      void current.result.then(() => { current.until = performance.now() + CONTROL_HEALTH_TTL_MS; });
    }
    return checked.result;
  };
}

const DYNAMIC_ROUTES: readonly [RegExp, string, number, 'backend_authorization' | 'provisioner_authorization', boolean][] = [
  [/^\/v1\/provisioning\/(bootstrap|rotate|describe|revoke|suspend|resume|archive|limits|ping)$/, 'provisioning-', 4096, 'provisioner_authorization', true],
  [/^\/v1\/recording\/(artifact|ack|delete|delivery-status|content-share)$/, 'recording-', 8192, 'backend_authorization', false],
  [/^\/v1\/transcription\/(artifact|ack)$/, 'transcription-', 2048, 'backend_authorization', false],
];

export function backendRoutes(store: Store, onManaged: () => void = () => {}, signalingUrl?: string) {
  const controlAnswers = controlHealth(store);
  async function post(req: IncomingMessage, res: ServerResponse, path: string) {
    const authorization = { backend_authorization: req.headers.authorization };
    const method = BACKEND_POSTS.get(path);
    if (method) {
      const result = await store.call<object>(method, { ...authorization, request: await readJson(req, 8192) });
      if (method === 'room-manage') onManaged();
      const named = method === 'issue-grant' && signalingUrl ? { signaling_url: signalingUrl, ...result } : result;
      res.end(JSON.stringify(named));
      return true;
    }
    for (const [pattern, prefix, limit, authKey, earlyNoStore] of DYNAMIC_ROUTES) {
      const match = path.match(pattern);
      if (!match) continue;
      if (earlyNoStore) res.setHeader('Cache-Control', 'no-store');
      const request = await readJson(req, limit);
      const result = await store.call<Artifact>(prefix + match[1], { [authKey]: req.headers.authorization, request });
      if (!earlyNoStore) res.setHeader('Cache-Control', 'no-store');
      if (prefix === 'recording-' && match[1] === 'artifact') await sendRecording(res, request.capture, result);
      else res.end(JSON.stringify(result));
      return true;
    }
    return false;
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'POST') return post(req, res, path);
    if (req.method !== 'GET') return false;
    if (path === '/v1/health') {
      const healthy = await controlAnswers();
      if (!healthy) res.statusCode = 503;
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify({ status: healthy ? 'ok' : 'unavailable' }));
      return true;
    }
    if (path === '/v1/beacon/resources') {
      const body = JSON.stringify(await store.call('beacon-resources', { beacon_authorization: req.headers.authorization }));
      res.setHeader('Cache-Control', 'no-store');
      sendTagged(req, res, body, etagOf(body));
      return true;
    }
    const authorization = { backend_authorization: req.headers.authorization };
    const operation = path.match(/^\/v1\/operations\/([^/]+)$/);
    const room = path.match(/^\/v1\/projects\/([^/]+)\/rooms\/([^/]+)$/);
    if (operation) res.end(JSON.stringify(await store.call('operation', { ...authorization, operation_id: decodeURIComponent(operation[1]) })));
    else if (room) res.end(JSON.stringify(await store.call('room', { ...authorization, project: decodeURIComponent(room[1]), room: decodeURIComponent(room[2]) })));
    else return false;
    return true;
  };
}
