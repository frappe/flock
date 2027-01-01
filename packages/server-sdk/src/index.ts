import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export type RoomRole = 'host' | 'cohost' | 'member' | 'guest';
export type MeetingType = 'open' | 'restricted';
export type GrantAction =
  | 'publish_audio'
  | 'publish_video'
  | 'publish_screen'
  | 'subscribe'
  | 'moderate_hands'
  | 'read_data'
  | 'send_data'
  | 'manage_data'
  | 'use_captions'
  | 'capture_video'
  | 'capture_transcription';

export interface FlockServerClientOptions {
  url: string;
  secret: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RtpCapabilitiesResult {
  capabilities: unknown;
  etag: string | null;
  notModified: boolean;
}

export interface EnsureRoomRequest {
  room: string;
  external_id?: string;
  settings?: { meeting_type?: MeetingType };
  operation_id?: string;
}

export interface EnsureRoomResponse {
  project: string;
  room: string;
  external_id: string;
  settings: { meeting_type?: MeetingType };
}

export interface EnsureSessionRequest {
  room: string;
  operation_id?: string;
  e2ee_required?: boolean;
  caption_title?: string;
}

export interface GetSessionRequest {
  room: string;
  retire_idle?: boolean;
}

export interface EndSessionRequest {
  room: string;
  session: string;
  operation_id?: string;
}

export interface SessionInfo {
  project: string;
  room: string;
  session: string;
  incarnation: number;
  status: string;
}

export interface EndSessionResponse extends SessionInfo {
  accepted: boolean;
  reason: string;
  connections: string[];
  assignments: Record<string, string[]>;
  unassigned: string[];
}

export interface CreateGrantRequest {
  room: string;
  subject: string;
  endpoint?: string;
  project?: string;
  session?: string;
  incarnation?: number;
  ttl?: number;
  actions?: readonly GrantAction[];
  role?: RoomRole;
  meeting_type?: MeetingType;
  approved?: boolean;
  display_name?: string;
  caption_title?: string;
  e2ee_required?: boolean;
  operation_id?: string;
  expected_resource_version?: number;
}

export interface CreateGrantResponse {
  token: string;
  project: string;
  room: string;
  session: string;
  incarnation: number;
  protocol: number;
  lobbyProtocol: number;
  signaling_url?: string;
  admission?: { status: string; role: RoomRole };
}

export interface ConfigureWebhookRequest {
  url: string | null;
  secret?: string;
}

export interface ConfigureWebhookResponse {
  configured: boolean;
  key_id: string;
}

export interface ModerateRequest {
  kind: 'remove_participant' | 'ban_subject' | 'end_room' | 'spotlight' | 'close_endpoint';
  room: string;
  session?: string;
  subject?: string | null;
  endpoint?: string;
  operation_id?: string;
}

export interface ModerateResponse {
  accepted: boolean;
  project: string;
  room: string;
  session: string | null;
  subject?: string | null;
  reason: string;
  connections: string[];
  assignments: Record<string, string[]>;
  unassigned: string[];
}

export interface LobbyEntry {
  id: string;
  revision: string;
  presence: string;
  connection: string;
  session: string;
  subject: string;
  endpoint: string;
  name: string;
  role: RoomRole;
  status: string;
  expires: number;
}

export interface RoomPolicyResponse {
  roles: Record<string, RoomRole>;
  approved: string[];
  denied: string[];
  entries: LobbyEntry[];
}

export interface ManageRoomRequest {
  room: string;
  session: string;
  actor: string;
  action: 'snapshot' | 'decide' | 'role' | 'moderate' | 'approve';
  entries?: ReadonlyArray<{ id: string; revision: string }>;
  subject?: string;
  decision?: 'admit' | 'deny';
  role?: RoomRole;
  kind?: 'remove_participant' | 'ban_subject';
  operation_id?: string;
}

export interface ManageRoomResponse {
  project: string;
  role?: RoomRole;
  waiting?: LobbyEntry[];
  accepted?: boolean;
  subject?: string;
  approved?: boolean;
  room?: string;
  session?: string;
  reason?: string;
  connections?: string[];
  assignments?: Record<string, string[]>;
  unassigned?: string[];
}

export interface OperationEnforcement {
  delivered_at: string | null;
  enforcement_receipt: string | null;
  assignment_receipts: string | null;
}

export interface OperationResponse {
  status: string;
  result: unknown;
  enforcement: OperationEnforcement | null;
}

export interface RoomSummaryResponse {
  project: string;
  id: string;
  participants: number;
}

export interface DownloadRecordingOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RecordingArtifact {
  body: ReadableStream<Uint8Array> | null;
  bytes: () => Promise<Uint8Array>;
  contentType: string | null;
  contentLength: number | null;
  state: string | null;
  durationMs: number | null;
}

export interface RecordingStatusResponse {
  acknowledged?: boolean;
  deleted?: boolean;
}

export interface TranscriptionSegment {
  source_id: string;
  speaker_id: string;
  speaker_name: string;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface TranscriptionGap {
  start_ms: number;
  end_ms: number;
  reason: string;
}

export interface TranscriptionArtifactResponse {
  text: string;
  segments: TranscriptionSegment[];
  gaps: TranscriptionGap[];
  state: string;
}

export interface TranscriptionAckResponse {
  acknowledged: boolean;
}

export type WebhookHeaders =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface VerifyWebhookOptions {
  rawBody: string | Uint8Array;
  headers: WebhookHeaders;
  secret: string | readonly string[];
  maxAgeSeconds?: number;
  nowSeconds?: number;
}

export type VerifyWebhookFailureReason =
  | 'missing_headers'
  | 'invalid_timestamp'
  | 'timestamp_out_of_range'
  | 'invalid_secret'
  | 'invalid_signature'
  | 'idempotency_key_mismatch';

export type VerifyWebhookResult =
  | { valid: true; timestamp: number; idempotencyKey: string | null; keyId: string | null }
  | { valid: false; reason: VerifyWebhookFailureReason };

const RETRYABLE_BY_CODE = new Map([
  ['control_unavailable', true],
  ['session_ending', true],
  ['project_budget_exceeded', false],
]);

export class FlockServerError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: string, status: number, message?: string, retryable?: boolean) {
    super(message || code || `HTTP ${status}`);
    this.name = 'FlockServerError';
    this.code = code;
    this.status = status;
    this.retryable = retryable ?? RETRYABLE_BY_CODE.get(code) ?? (status >= 500 || status === 429);
  }
}

function readHeader(headers: WebhookHeaders, name: string): string | null {
  if (headers instanceof Headers) {
    const value = headers.get(name);
    return value && value.length > 0 ? value : null;
  }
  const target = name.toLowerCase();
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || raw === undefined) continue;
    const value = typeof raw === 'string' ? raw : raw[0];
    return value && value.length > 0 ? value : null;
  }
  return null;
}

function parseOptionalNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

async function throwHttpError(response: Response): Promise<never> {
  let parsedCode = '';
  let parsedMessage = '';
  try {
    const payload: unknown = await response.json();
    if (typeof payload === 'object' && payload !== null) {
      if ('code' in payload && typeof payload.code === 'string') parsedCode = payload.code;
      if ('message' in payload && typeof payload.message === 'string') parsedMessage = payload.message;
    }
  } catch {
    parsedCode = '';
  }
  const code = parsedCode || (response.status >= 500 ? 'control_unavailable' : 'invalid_request');
  throw new FlockServerError(code, response.status, parsedMessage || code);
}

export class FlockServerClient {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: FlockServerClientOptions) {
    const baseUrl = options.url.trim().replace(/\/+$/, '');
    if (!baseUrl) throw new FlockServerError('invalid_request', 0, 'FlockServerClient requires a non-empty url');
    const secret = options.secret.trim();
    if (!secret) throw new FlockServerError('invalid_request', 0, 'FlockServerClient requires a non-empty secret');
    const timeoutMs = options.timeoutMs ?? 5000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new FlockServerError('invalid_request', 0, 'FlockServerClient timeoutMs must be a positive number');
    }
    this.baseUrl = baseUrl;
    this.secret = secret;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private async send(
    method: 'GET' | 'POST',
    path: string,
    opts?: {
      body?: unknown;
      auth?: boolean;
      etag?: string;
      allowNotModified?: boolean;
      headerTimeoutOnly?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<Response> {
    const headers = new Headers();
    if (opts?.auth !== false) headers.set('Authorization', `Bearer ${this.secret}`);
    if (opts?.etag) headers.set('If-None-Match', opts.etag);
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new FlockServerError('invalid_request', 0, 'timeoutMs must be a positive number', false);
    }
    let headerTimer: ReturnType<typeof setTimeout> | null = null;
    let signal: AbortSignal;
    if (opts?.headerTimeoutOnly && opts.timeoutMs === undefined) {
      const controller = new AbortController();
      headerTimer = setTimeout(() => controller.abort(new DOMException('Request timeout', 'TimeoutError')), timeoutMs);
      signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
    } else {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      signal = opts?.signal ? AbortSignal.any([timeoutSignal, opts.signal]) : timeoutSignal;
    }
    const init: RequestInit = {
      method,
      headers,
      redirect: 'manual',
      signal,
    };
    if (method === 'POST') {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(opts?.body ?? {});
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (error) {
      if (error instanceof FlockServerError) throw error;
      throw new FlockServerError('control_unavailable', 0, error instanceof Error ? error.message : String(error));
    } finally {
      if (headerTimer !== null) clearTimeout(headerTimer);
    }
    if (response.status >= 300 && response.status < 400 && !(opts?.allowNotModified && response.status === 304)) {
      await response.body?.cancel().catch(() => {});
      throw new FlockServerError('redirect_refused', response.status, `HTTP ${response.status} redirect refused`, false);
    }
    return response;
  }

  private async parseJson<T>(response: Response): Promise<T> {
    try {
      return await response.json();
    } catch {
      throw new FlockServerError('control_unavailable', response.status, 'Invalid JSON response', true);
    }
  }

  private async requestJson<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, { body });
    if (!response.ok) await throwHttpError(response);
    return this.parseJson<T>(response);
  }

  async rtpCapabilities(etag?: string): Promise<RtpCapabilitiesResult> {
    const response = await this.send('GET', '/v1/rtp-capabilities', { auth: false, etag, allowNotModified: true });
    if (response.status === 304) {
      return { capabilities: null, etag: response.headers.get('etag'), notModified: true };
    }
    if (!response.ok) await throwHttpError(response);
    const capabilities: unknown = await this.parseJson<unknown>(response);
    return { capabilities, etag: response.headers.get('etag'), notModified: false };
  }

  private postWithOperationId<T>(path: string, params: { operation_id?: string }): Promise<T> {
    return this.requestJson('POST', path, { ...params, operation_id: params.operation_id ?? randomUUID() });
  }

  ensureRoom(params: EnsureRoomRequest): Promise<EnsureRoomResponse> {
    return this.postWithOperationId('/v1/rooms/ensure', params);
  }

  ensureSession(params: EnsureSessionRequest): Promise<SessionInfo> {
    return this.postWithOperationId('/v1/sessions/ensure', params);
  }

  getSession(params: GetSessionRequest): Promise<SessionInfo | null> {
    return this.requestJson('POST', '/v1/sessions/get', params);
  }

  endSession(params: EndSessionRequest): Promise<EndSessionResponse> {
    return this.postWithOperationId('/v1/sessions/end', params);
  }

  createGrant(params: CreateGrantRequest): Promise<CreateGrantResponse> {
    return this.requestJson('POST', '/v1/grants', params);
  }

  configureWebhook(params: ConfigureWebhookRequest): Promise<ConfigureWebhookResponse> {
    return this.requestJson('POST', '/v1/webhooks', params);
  }

  moderate(params: ModerateRequest): Promise<ModerateResponse> {
    return this.postWithOperationId('/v1/moderation', params);
  }

  roomPolicy(params: { room: string; session: string }): Promise<RoomPolicyResponse> {
    return this.requestJson('POST', '/v1/rooms/policy', params);
  }

  manageRoom(params: ManageRoomRequest): Promise<ManageRoomResponse> {
    return params.action === 'snapshot'
      ? this.requestJson('POST', '/v1/rooms/manage', params)
      : this.postWithOperationId('/v1/rooms/manage', params);
  }

  getOperation(operationId: string): Promise<OperationResponse> {
    return this.requestJson('GET', `/v1/operations/${encodePathSegment(operationId, 'operationId')}`);
  }

  getRoom(project: string, room: string): Promise<RoomSummaryResponse> {
    return this.requestJson(
      'GET',
      `/v1/projects/${encodePathSegment(project, 'project')}/rooms/${encodePathSegment(room, 'room')}`,
    );
  }

  async downloadRecording(capture: string, options?: DownloadRecordingOptions): Promise<RecordingArtifact> {
    const response = await this.send('POST', '/v1/recording/artifact', {
      body: { capture },
      headerTimeoutOnly: true,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });
    if (!response.ok) await throwHttpError(response);
    return {
      body: response.body,
      bytes: async () => new Uint8Array(await response.arrayBuffer()),
      contentType: response.headers.get('content-type'),
      contentLength: parseOptionalNumber(response.headers.get('content-length')),
      state: response.headers.get('x-flock-recording-state'),
      durationMs: parseOptionalNumber(response.headers.get('x-flock-recording-duration-ms')),
    };
  }

  ackRecording(capture: string): Promise<RecordingStatusResponse> {
    return this.requestJson('POST', '/v1/recording/ack', { capture });
  }

  deleteRecording(capture: string): Promise<RecordingStatusResponse> {
    return this.requestJson('POST', '/v1/recording/delete', { capture });
  }

  recordingDeliveryStatus(capture: string): Promise<RecordingStatusResponse> {
    return this.requestJson('POST', '/v1/recording/delivery-status', { capture });
  }

  getTranscription(capture: string): Promise<TranscriptionArtifactResponse> {
    return this.requestJson('POST', '/v1/transcription/artifact', { capture });
  }

  ackTranscription(capture: string): Promise<TranscriptionAckResponse> {
    return this.requestJson('POST', '/v1/transcription/ack', { capture });
  }
}

function encodePathSegment(value: string, label: string): string {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') throw new RangeError(`${label} must be a valid path segment`);
  for (let i = 0; i < value.length; i++) { const n = value.charCodeAt(i); if (n < 32 || n === 127) throw new RangeError(`${label} must be a valid path segment`); }
  return encodeURIComponent(value);
}

function signedWebhookEventId(bodyBytes: Buffer): string | null {
  try {
    const parsed: unknown = JSON.parse(bodyBytes.toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'id' in parsed && typeof parsed.id === 'string' && parsed.id.length > 0) return parsed.id;
  } catch {}
  return null;
}

export function verifyWebhookSignature(options: VerifyWebhookOptions): VerifyWebhookResult {
  const timestamp = readHeader(options.headers, 'x-flock-timestamp');
  const signature = readHeader(options.headers, 'x-flock-signature');
  if (!timestamp || !signature) return { valid: false, reason: 'missing_headers' };
  if (!/^[0-9]{1,12}$/.test(timestamp)) return { valid: false, reason: 'invalid_timestamp' };
  const parsedTimestamp = Number(timestamp);
  const nowSeconds = options.nowSeconds ?? Date.now() / 1000;
  const maxAgeSeconds = options.maxAgeSeconds ?? 300;
  if (
    !Number.isFinite(nowSeconds) ||
    !Number.isFinite(maxAgeSeconds) ||
    maxAgeSeconds < 0 ||
    Math.abs(nowSeconds - parsedTimestamp) > maxAgeSeconds
  ) {
    return { valid: false, reason: 'timestamp_out_of_range' };
  }
  const candidateSecrets = (typeof options.secret === 'string' ? [options.secret] : options.secret).filter(
    value => value.length > 0,
  );
  if (candidateSecrets.length === 0) return { valid: false, reason: 'invalid_secret' };
  const bodyBytes =
    typeof options.rawBody === 'string'
      ? Buffer.from(options.rawBody, 'utf8')
      : Buffer.from(options.rawBody.buffer, options.rawBody.byteOffset, options.rawBody.byteLength);
  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), bodyBytes]);
  const receivedBytes = Buffer.from(signature.trim().toLowerCase(), 'utf8');
  for (const secret of candidateSecrets) {
    const expectedBytes = Buffer.from(createHmac('sha256', secret).update(signedPayload).digest('hex'), 'utf8');
    if (receivedBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(receivedBytes, expectedBytes)) {
      const headerIdempotency = readHeader(options.headers, 'x-flock-idempotency-key');
      const bodyId = signedWebhookEventId(bodyBytes);
      if (bodyId !== null && headerIdempotency !== null && headerIdempotency !== bodyId) {
        return { valid: false, reason: 'idempotency_key_mismatch' };
      }
      return {
        valid: true,
        timestamp: parsedTimestamp,
        idempotencyKey: bodyId ?? headerIdempotency,
        keyId: readHeader(options.headers, 'x-flock-key-id'),
      };
    }
  }
  return { valid: false, reason: 'invalid_signature' };
}
