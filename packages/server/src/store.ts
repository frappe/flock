import { repoRoot } from './paths.js';
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { AuthError } from "./auth.js";
import { acceptsGzip } from "./http-encoding.js";

const retryableMethods = new Set([
  'health', 'pending', 'reconcile', 'retire', 'lease', 'receipt',
  'inspect-grant', 'usage-checkpoints', 'usage-retirement',
  'transcription-maintain', 'transcription-usage', 'transcription-usage-ack',
  'transcription-metrics', 'recording-maintain', 'recording-usage',
  'recording-usage-ack', 'recording-status', 'recording-verify', 'release-connection',
]);

const compress = promisify(gzip);
const SMALLEST_COMPRESSED_BODY = 1024;

export function openStore() {
  let controlReadsGzip = false;
  const dir = process.env.FLOCK_DATA_DIR ?? resolve(repoRoot,'.dev/data');
  const secretFile = process.env.FLOCK_NODE_SECRET_FILE || process.env.FLOCK_FLEET_SECRET_FILE || resolve(dir, 'fleet-secret');
  const readSecret = () => readFileSync(secretFile, 'utf8').trim();
  let secret = readSecret();
  if (!secret) throw new Error(`${secretFile} is empty`);
  function refreshSecret() {
    try { secret = readSecret() || secret; } catch (error) { console.error('Control secret unreadable', error instanceof Error ? error.message : String(error)); }
  }
  const timeoutMs = Math.max(1000, Math.min(30000, Number(process.env.CONTROL_TIMEOUT_MS ?? 5000) || 5000));
  async function invoke<T>(method: string, body: unknown, observe?: (timing: {elapsedMs:number;serverTiming:string|null})=>void): Promise<T> {
    const started = performance.now();
    const sent = secret;
    const json = JSON.stringify(body);
    const compressed = controlReadsGzip && retryableMethods.has(method) && json.length >= SMALLEST_COMPRESSED_BODY;
    const headers = new Headers({ authorization: `Bearer ${sent}`, 'x-flock-protocol': '1', 'content-type': 'application/json' });
    if (compressed) headers.set('content-encoding', 'gzip');
    let response: Response;
    try {
      response = await fetch(`${process.env.CONTROL_URL ?? `http://127.0.0.1:${process.env.CONTROL_PORT ?? 8020}`}/internal/v1/${method}`, {
        method: 'POST',
        headers,
        body: compressed ? new Uint8Array(await compress(json)) : json,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AuthError('control_unavailable', error instanceof Error ? error.message : String(error));
    }
    controlReadsGzip = acceptsGzip(response.headers.get('accept-encoding'));
    const text = await response.text().catch(() => '');
    let result: unknown;
    try {
      result = text ? JSON.parse(text) : {};
    } catch {
      throw new AuthError('control_unavailable', `Control returned non-JSON HTTP ${response.status}`);
    }
    observe?.({elapsedMs:performance.now()-started,serverTiming:response.headers.get('server-timing')});
    if(process.env.SCALE_TRACE==='1')console.log('SCALE_CONTROL',JSON.stringify({method,elapsedMs:performance.now()-started,serverTiming:response.headers.get('server-timing'),status:response.status}));
    if (!response.ok) {
      const errorRecord = typeof result === 'object' && result !== null ? result : undefined;
      const rawCode = errorRecord && 'code' in errorRecord ? errorRecord.code : undefined;
      const rawMessage = errorRecord && 'message' in errorRecord ? errorRecord.message : undefined;
      if (rawCode === 'invalid_node_credentials') {
        refreshSecret();
        if (secret !== sent) return invoke<T>(method, body, observe);
      }
      const code = typeof rawCode === 'string' && rawCode ? rawCode : (response.status >= 500 ? 'control_unavailable' : 'invalid_request');
      throw new AuthError(code, typeof rawMessage === 'string' && rawMessage ? rawMessage : code);
    }
    // SAFETY: control endpoint JSON schema matches the caller-requested store method contract.
    return result as T;
  }
  return {
    async call<T = unknown>(method: string, body: unknown, observe?: (timing: {elapsedMs:number;serverTiming:string|null})=>void): Promise<T> {
      try {
        return await invoke<T>(method, body, observe);
      } catch (error) {
        if (error instanceof AuthError && error.code === 'control_unavailable' && retryableMethods.has(method)) {
          await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(Math.random() * 100)));
          return invoke<T>(method, body, observe);
        }
        throw error;
      }
    },
  };
}
