import {setTimeout as delay} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';

type UsageEvidence = {
  sfu_egress: string;
  watermarks: {generation: string; leg_type: string; cumulative: string; window_end: string}[];
};

export async function waitForUsageEvidence(
  request: (signal: AbortSignal) => Promise<Response>,
  accepted: (view: UsageEvidence) => boolean,
  {deadlineMs = 30_000, requestMs = 5000, delayMs = 500} = {},
): Promise<UsageEvidence> {
  const deadline = performance.now() + deadlineMs;
  let pending = 'receipt still missing';
  for (;;) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw Error(`Usage evidence deadline exceeded (${pending})`);
    const signal = AbortSignal.timeout(Math.min(remaining, requestMs));
    try {
      const response = await request(signal);
      if (response.ok) {
        const view: UsageEvidence = await response.json();
        if (performance.now() < deadline && accepted(view)) return view;
        pending = 'receipt still missing';
      } else {
        await response.body?.cancel();
        if (![502, 503, 504].includes(response.status)) throw Error(`Usage evidence HTTP ${response.status}`);
        pending = `last response HTTP ${response.status}`;
      }
    } catch (error) {
      if (!signal.aborted || !(error instanceof Error) || (error.name !== 'TimeoutError' && error.name !== 'AbortError')) throw error;
      pending = 'last request timed out';
    }
    await delay(Math.min(delayMs, Math.max(0, deadline - performance.now())));
  }
}
