import { AuthError } from './auth.js';
import { errorMessage } from './http-errors.js';

const outcomes = ['ok', 'refused', 'retry', 'abandoned', 'failed'] as const;
type JoinOutcome = typeof outcomes[number];

const failedCodes = new Set([
  'control_unavailable',
  'metering_unavailable',
  'media_capacity',
  'replacement_unavailable',
  'fence_required',
  'lease_expired',
]);
const retryCodes = new Set(['room_busy', 'retry_required']);

function classify(error: unknown, connected: boolean): JoinOutcome {
  if (error instanceof AuthError && failedCodes.has(error.code)) return 'failed';
  if (!connected) return 'abandoned';
  if (!(error instanceof AuthError)) return 'failed';
  return retryCodes.has(error.code) ? 'retry' : 'refused';
}

export class JoinCounter {
  private readonly counts: Record<JoinOutcome, number> = {ok: 0, refused: 0, retry: 0, abandoned: 0, failed: 0};

  joined() {
    this.counts.ok++;
  }

  rejected(error: unknown, connected: boolean) {
    const outcome = classify(error, connected);
    this.counts[outcome]++;
    if (outcome !== 'failed') return;
    const code = error instanceof AuthError ? error.code : 'internal_error';
    console.warn(JSON.stringify({event: 'join_failed', code, message: errorMessage(error).slice(0, 200)}));
  }

  lines() {
    return [
      '# HELP flock_joins_total Join requests by result since the gateway started',
      '# TYPE flock_joins_total counter',
      ...outcomes.map(outcome => `flock_joins_total{result="${outcome}"} ${this.counts[outcome]}`),
    ];
  }
}
