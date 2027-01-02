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
export type PreEncodedBroadcast = {encoded: string; prefix: string; prefixBytes: number; encodedBytes: number};
export type RecordedFrame = {frame: string; bytes: number};

const digitCount = (n: number): number =>
  n < 10 ? 1 : n < 100 ? 2 : n < 1000 ? 3 : n < 10000 ? 4 : n < 100000 ? 5 : n < 1000000 ? 6 : String(n).length;

export function prepareBroadcast(message: ContinuityMessage): PreEncodedBroadcast {
  if (Object.hasOwn(message, 'seq')) throw new Error('Continuity message cannot include top-level seq');
  const encoded = JSON.stringify(message);
  const encodedBytes = Buffer.byteLength(encoded);
  return {encoded, prefix: encoded.slice(0, -1), prefixBytes: encodedBytes - 1, encodedBytes};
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

export class SignalingContinuity {
  readonly key = randomBytes(32).toString('base64url');
  private cursor = 0;
  private bytes = 0;
  private frames: ({seq: number; frame: string; bytes: number} | undefined)[] = [];
  private frameHead = 0;
  private replies = new Map<string, {at: number; fingerprint: string; result: unknown; bytes: number}>();
  private replyBytes = 0;
  private inflight = new Map<string, {fingerprint: string; promise: Promise<unknown>}>();
  timer?: ReturnType<typeof setTimeout>;
  rebinding = false;
  leavingAt = -Infinity;

  graceMs(code: number): number {
    return code === 1001 && performance.now() - this.leavingAt < leavingGraceMs ? leavingGraceMs : signalingGraceMs;
  }

  private pushFrame(seq: number, frame: string, bytes: number): RecordedFrame {
    this.frames.push({seq, frame, bytes});
    this.bytes += bytes;
    while (this.bytes > replayBudget && this.frameHead < this.frames.length) {
      const dropped = this.frames[this.frameHead];
      this.frames[this.frameHead] = undefined;
      this.frameHead++;
      if (dropped) this.bytes -= dropped.bytes;
    }
    if (this.frameHead === this.frames.length) {
      this.frames.length = 0;
      this.frameHead = 0;
    } else if (this.frameHead >= 128 && this.frameHead * 2 >= this.frames.length) {
      this.frames = this.frames.slice(this.frameHead);
      this.frameHead = 0;
    }
    return {frame, bytes};
  }

  record(message: ContinuityMessage): string {
    const seq = ++this.cursor;
    const frame = JSON.stringify({...message, seq});
    return this.pushFrame(seq, frame, Buffer.byteLength(frame)).frame;
  }
  recordPreEncodedFrame(prefixWithoutClosingBrace: string, prefixBytes?: number): RecordedFrame {
    const seq = ++this.cursor;
    const frame = `${prefixWithoutClosingBrace},"seq":${seq}}`;
    const bytes = prefixBytes !== undefined ? prefixBytes + 8 + digitCount(seq) : Buffer.byteLength(frame);
    return this.pushFrame(seq, frame, bytes);
  }
  recordPreEncoded(prefixWithoutClosingBrace: string, prefixBytes?: number): string {
    return this.recordPreEncodedFrame(prefixWithoutClosingBrace, prefixBytes).frame;
  }

  get retainedFrameBytes(): number {
    let total = 0;
    for (let i = 0; i < this.frames.length; i++) {
      const slot = this.frames[i];
      if (slot) total += slot.bytes;
    }
    return total;
  }

  replay(cursor: unknown): string[] | undefined {
    const oldest = this.frameHead < this.frames.length ? this.frames[this.frameHead]!.seq : this.cursor + 1;
    if (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) ||
        cursor < oldest - 1 || cursor > this.cursor) return undefined;
    const start = this.frameHead + Math.max(0, cursor - oldest + 1);
    const out: string[] = [];
    for (let i = start; i < this.frames.length; i++) out.push(this.frames[i]!.frame);
    return out;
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
