import {createHash, randomBytes} from 'node:crypto';

const signalingGraceMs = 75_000;
const leavingGraceMs = 5_000;
const replayBudget = 512 * 1024;
const maxCachedReplies = 512;
const maxReplyBytes = 512 * 1024;
const replyTtlMs = 120_000;

export const IDEMPOTENT_METHODS = new Set([
  'toggleCapture', 'toggleTranscription', 'toggleCaptions',
  'roomDataConfigure', 'roomDataWrite', 'moderateParticipant', 'decideLobby', 'setRole',
  'createPoll', 'votePoll', 'closePoll', 'pinChat', 'setHand', 'react', 'sendChat',
  'rosterSnapshot', 'renew', 'restartIce', 'setReceiveCapabilities', 'setReceiverDemand',
  'requestKeyFrame', 'pauseProducer', 'resumeProducer', 'leaving',
  'createTransport',
  'produce',
  'consume',
  'connectTransport',
  'resume',
  'closeTransport',
  'closeProducer',
  'closeConsumer',
]);

export type ReplyLookup =
  | {hit: true; result: unknown}
  | {conflict: true}
  | undefined;

export type InflightLookup =
  | {hit: true; promise: Promise<unknown>}
  | {conflict: true}
  | undefined;

export type ContinuityMessage = {event: string; data?: unknown; seq?: never};
export type PreEncodedBroadcast = {encoded: string; prefix: string};

export function prepareBroadcast(message: ContinuityMessage): PreEncodedBroadcast {
  if (Object.hasOwn(message, 'seq')) throw new Error('Continuity message cannot include top-level seq');
  const encoded = JSON.stringify(message);
  return {encoded, prefix: encoded.slice(0, -1)};
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(item => canonicalJson(item)).join(',') + ']';
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return '{' + entries
    .map(([key, entryValue]) => JSON.stringify(key) + ':' + canonicalJson(entryValue))
    .join(',') + '}';
}

export function opFingerprint(method: string, data: unknown): string {
  return method + ':' + createHash('sha256').update(canonicalJson(data ?? {})).digest('hex');
}

const shareWhilePending = new Set([
  'join','enterLobby','resumeSignal','leave','leaving','renew','rosterSnapshot',
  'toggleCapture','toggleTranscription','toggleCaptions','restartIce','setReceiveCapabilities','setReceiverDemand',
  'createTransport','connectTransport','closeTransport','produce','pauseProducer','resumeProducer','closeProducer',
  'consume','resume','closeConsumer','requestKeyFrame',
  'snapshot','transport','connect','release','setPreferredLayers',
]);

export class SocketReplay {
  private received = 0;
  private last?: {key:string; fingerprint:string; result:unknown; at:number; through:number};

  arrive() { return ++this.received; }

  clear() { this.last = undefined; }

  lookup(arrival:number, id:unknown, opId:string|undefined, method:string, data:unknown, fingerprint = opFingerprint(method,data)) {
    const key = opId ? 'op:' + opId : typeof id === 'number' || typeof id === 'string' ? JSON.stringify(id) : undefined;
    if (!key) return;

    const last = this.last;
    if (last && last.key === key && performance.now() - last.at < 10000) {
      if (last.fingerprint === fingerprint) return {result:last.result};
      if (opId) return {conflict:true};
    }
    if (last && arrival <= last.through && last.fingerprint === fingerprint && shareWhilePending.has(method)) return {result:last.result};
    this.last = undefined;
    return {save:(result:unknown) => { this.last = {key, fingerprint, result, at:performance.now(), through:this.received}; }};
  }
}

export class SignalingContinuity {
  readonly key = randomBytes(32).toString('base64url');
  private cursor = 0;
  private bytes = 0;
  private frames: {seq: number; frame: string; bytes: number}[] = [];
  private replies = new Map<string, {at: number; fingerprint: string; result: unknown; bytes: number}>();
  private replyBytes = 0;
  private inflight = new Map<string, {fingerprint: string; promise: Promise<unknown>}>();
  timer?: ReturnType<typeof setTimeout>;
  rebinding = false;
  leavingAt = -Infinity;

  graceMs(code: number): number {
    return code === 1001 && performance.now() - this.leavingAt < leavingGraceMs ? leavingGraceMs : signalingGraceMs;
  }

  private pushFrame(seq: number, frame: string): string {
    const bytes = Buffer.byteLength(frame);
    this.frames.push({seq, frame, bytes});
    this.bytes += bytes;
    let dropped = 0;
    while (this.bytes > replayBudget) this.bytes -= this.frames[dropped++].bytes;
    if (dropped) this.frames.splice(0, dropped);
    return frame;
  }

  record(message: ContinuityMessage): string { const seq = ++this.cursor; return this.pushFrame(seq, JSON.stringify({...message, seq})); }
  recordPreEncoded(prefixWithoutClosingBrace: string): string { const seq = ++this.cursor; return this.pushFrame(seq, `${prefixWithoutClosingBrace},"seq":${seq}}`); }

  replay(cursor: unknown): string[] | undefined {
    const oldest = this.frames[0]?.seq ?? this.cursor + 1;
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) ||
        cursor < oldest - 1 || cursor > this.cursor) return undefined;
    return this.frames.filter(frame => frame.seq > cursor).map(frame => frame.frame);
  }

  getReply(opId: string, fingerprint: string): ReplyLookup {
    const entry = this.replies.get(opId);
    if (!entry) return undefined;
    if (Date.now() - entry.at > replyTtlMs) {
      this.replies.delete(opId);
      this.replyBytes -= entry.bytes;
      return undefined;
    }
    if (entry.fingerprint !== fingerprint) return {conflict: true};
    this.replies.delete(opId);
    this.replies.set(opId, entry);
    return {hit: true, result: entry.result};
  }

  getInflight(opId: string, fingerprint: string): InflightLookup {
    const entry = this.inflight.get(opId);
    if (!entry) return undefined;
    if (entry.fingerprint !== fingerprint) return {conflict: true};
    return {hit: true, promise: entry.promise};
  }

  setInflight(opId: string, fingerprint: string, promise: Promise<unknown>): void {
    this.inflight.set(opId, {fingerprint, promise});
  }

  clearInflight(opId: string, promise: Promise<unknown>): void {
    if (this.inflight.get(opId)?.promise === promise) this.inflight.delete(opId);
  }

  setReply(opId: string, fingerprint: string, result: unknown): void {
    const now = Date.now();
    const existing = this.replies.get(opId);
    if (existing) {
      this.replies.delete(opId);
      this.replyBytes -= existing.bytes;
    }
    const serialized = JSON.stringify(result ?? null);
    const bytes = serialized ? Buffer.byteLength(serialized) : 4;
    if (bytes > maxReplyBytes) return;
    this.replies.set(opId, {at: now, fingerprint, result, bytes});
    this.replyBytes += bytes;
    while (this.replies.size > maxCachedReplies || this.replyBytes > maxReplyBytes) {
      const oldestKey = this.replies.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.replies.get(oldestKey)!;
      this.replies.delete(oldestKey);
      this.replyBytes -= oldest.bytes;
    }
  }

  invalidateResultId(method: string, id: string): void {
    const prefix = method + ':';
    for (const [opId, entry] of this.replies) {
      if (
        entry.fingerprint.startsWith(prefix) &&
        typeof entry.result === 'object' &&
        entry.result !== null &&
        'id' in entry.result &&
        entry.result.id === id
      ) {
        this.replies.delete(opId);
        this.replyBytes -= entry.bytes;
      }
    }
  }

  clearReplies(): void {
    this.replies.clear();
    this.replyBytes = 0;
  }

  get cachedReplyBytes(): number {
    return this.replyBytes;
  }
}
