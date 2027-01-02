import type { CallErrorCode, EndReason } from './types.js';

const CODES: Readonly<Record<CallErrorCode, readonly string[]>> = {
  access_denied: [
    'grant_replayed', 'invalid_credentials', 'invalid_grant', 'lobby_denied', 'outside_authority', 'removed', 'scope_mismatch',
  ],
  access_expired: ['authority_closed', 'authority_expired', 'grant_expired', 'lease_expired'],
  action_denied: [],
  banned: ['subject_banned'],
  cancelled: ['activation_cancelled', 'obsolete_activation', 'obsolete_capture'],
  capacity_reached: [
    'capacity_exceeded', 'data_limit', 'media_capacity', 'poll_limit', 'project_budget_exceeded', 'project_connection_limit',
    'project_recording_limit', 'project_room_limit', 'project_speech_limit', 'project_turn_limit', 'rate_limited', 'room_full', 'usage_rate_exceeded',
  ],
  captions_encrypted: [],
  captions_unavailable: [],
  client_closed: ['attachment_replaced', 'endpoint_closed'],
  connection_lost: [
    'connection_closed', 'connection_failed', 'control_unavailable', 'ice_refresh_failed', 'media_recovery_exhausted', 'media_unavailable',
    'metering_unavailable', 'not_connected', 'reconnect_timeout', 'replacement_unavailable', 'resume_unavailable', 'retry_required',
    'slow_consumer', 'socket_closed',
  ],
  device_in_use: [],
  device_not_found: ['invalid_capture'],
  invalid_request: ['message_too_large', 'not_found'],
  invalid_state: ['data_conflict', 'not_joined', 'operation_conflict', 'poll_closed', 'room_busy', 'stale_lobby', 'version_conflict'],
  permission_denied: [],
  recording_busy: ['capture_busy', 'capture_conflict', 'processing_busy'],
  recording_encrypted: ['capture_encrypted', 'e2ee_unsupported'],
  recording_storage_limit: ['capture_storage_limit'],
  recording_unavailable: [
    'capture_capacity', 'capture_output_disabled', 'capture_unavailable', 'processing_capacity', 'recording_capacity', 'transcription_unavailable',
  ],
  relay_unavailable: ['turn_unavailable'],
  room_ended: [],
  session_ended: ['session_ending', 'session_required'],
  timeout: ['connection_timeout', 'join_budget_exceeded', 'request_timeout'],
  unknown: [],
  unsupported: [
    'codec_unsupported', 'rtp_hook_not_invoked', 'unsupported_data', 'unsupported_execution_protocol', 'unsupported_output', 'unsupported_protocol',
  ],
};
const isCode = (code: string): code is CallErrorCode => Object.hasOwn(CODES, code);
const BY_DETAIL = new Map<string, CallErrorCode>();
for (const code of Object.keys(CODES)) {
  if (!isCode(code)) continue;
  BY_DETAIL.set(code, code);
  for (const detail of CODES[code]) BY_DETAIL.set(detail, code);
}
const DEVICE_ERRORS = new Map<string, CallErrorCode>([
  ['AbortError', 'device_in_use'],
  ['NotAllowedError', 'permission_denied'],
  ['NotFoundError', 'device_not_found'],
  ['NotReadableError', 'device_in_use'],
  ['OverconstrainedError', 'device_not_found'],
  ['SecurityError', 'permission_denied'],
]);
const RETRYABLE: ReadonlySet<string> = new Set(['capacity_reached', 'connection_lost', 'recording_busy', 'room_busy', 'session_ending', 'timeout']);
const END_REASONS = new Map<string, EndReason>([
  ['attachment_replaced', 'moved_to_another_client'],
  ['removed', 'removed'],
  ['scope_mismatch', 'session_ended'],
]);
const END_REASONS_BY_CODE = new Map<CallErrorCode, EndReason>([
  ['access_denied', 'access_expired'],
  ['access_expired', 'access_expired'],
  ['banned', 'banned'],
  ['client_closed', 'moved_to_another_client'],
  ['room_ended', 'room_ended'],
  ['session_ended', 'session_ended'],
]);

export class CallError extends Error {
  override readonly name = 'CallError';
  readonly code: CallErrorCode;
  readonly detail: string;
  readonly retryable: boolean;

  constructor(code: CallErrorCode, message: string, options: { cause?: unknown; retryable?: boolean; detail?: string } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.detail = options.detail ?? code;
    this.retryable = options.retryable ?? (this.detail !== 'project_budget_exceeded' && (RETRYABLE.has(this.detail) || RETRYABLE.has(code)));
  }
}

function property(error: unknown, key: 'code' | 'name'): string | undefined {
  if (typeof error !== 'object' || error === null || !(key in error)) return undefined;
  const value: unknown = key === 'code' && 'code' in error ? error.code : 'name' in error ? error.name : undefined;
  return typeof value === 'string' ? value : undefined;
}

export function toCallError(error: unknown, context?: 'device'): CallError {
  if (error instanceof CallError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const name = property(error, 'name') ?? '';
  const deviceCode = context === 'device' ? DEVICE_ERRORS.get(name) : undefined;
  if (deviceCode) return new CallError(deviceCode, message, { cause: error, detail: name });
  if (name === 'AbortError') return new CallError('cancelled', message, { cause: error, detail: name });
  const detail = property(error, 'code') ?? 'unknown';
  const code = BY_DETAIL.get(detail) ?? (detail.startsWith('invalid_') ? 'invalid_request' : 'unknown');
  return new CallError(code, message, { cause: error, detail });
}

export function endReasonOf(error: CallError | undefined): EndReason {
  if (!error) return 'connection_lost';
  return END_REASONS.get(error.detail) ?? END_REASONS_BY_CODE.get(error.code) ?? 'connection_lost';
}

export const cancelled = (message: string) => new CallError('cancelled', message);
