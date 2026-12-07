import { repoRoot } from './paths.js';
// Gateway adapter only. Durable policy and identities belong to the control app.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AuthError } from "./auth.js";

const retryableMethods = new Set([
  'health', 'pending', 'reconcile', 'retire', 'lease', 'receipt',
  'inspect-grant', 'usage-checkpoints', 'usage-retirement',
  'transcription-maintain', 'transcription-usage', 'transcription-usage-ack',
  'transcription-metrics', 'recording-maintain', 'recording-usage',
  'recording-usage-ack', 'recording-status', 'release-connection',
]);

export function openStore() {
  const dir = process.env.FLOCK_DATA_DIR ?? resolve(repoRoot,'.dev/data');
  const fleet = readFileSync(resolve(dir, 'fleet-secret'), 'utf8').trim();
  const timeoutMs = Math.max(1000, Math.min(30000, Number(process.env.CONTROL_TIMEOUT_MS ?? 5000) || 5000));
  async function invoke<T>(method: string, body: unknown, observe?: (timing: {elapsedMs:number;serverTiming:string|null})=>void): Promise<T> {
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${process.env.CONTROL_URL ?? `http://127.0.0.1:${process.env.CONTROL_PORT ?? 8020}`}/internal/v1/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${fleet}`, 'x-flock-protocol': '1', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new AuthError('control_unavailable', error instanceof Error ? error.message : String(error));
    }
    const text = await response.text().catch(() => '');
    let result: any;
    try {
      result = text ? JSON.parse(text) : {};
    } catch {
      throw new AuthError('control_unavailable', `Control returned non-JSON HTTP ${response.status}`);
    }
    observe?.({elapsedMs:performance.now()-started,serverTiming:response.headers.get('server-timing')});
    if(process.env.SCALE_TRACE==='1')console.log('SCALE_CONTROL',JSON.stringify({method,elapsedMs:performance.now()-started,serverTiming:response.headers.get('server-timing'),status:response.status}));
    if (!response.ok) {
      const code = typeof result?.code === 'string' && result.code ? result.code : (response.status >= 500 ? 'control_unavailable' : 'invalid_request');
      throw new AuthError(code, typeof result?.message === 'string' && result.message ? result.message : code);
    }
    return result as T;
  }
  return {
    async call<T = any>(method: string, body: unknown, observe?: (timing: {elapsedMs:number;serverTiming:string|null})=>void): Promise<T> {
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
