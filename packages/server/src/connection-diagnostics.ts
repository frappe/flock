import type {types} from 'mediasoup';

export type DiagnosticFields = Record<string, string | number | boolean | undefined>;
type Log = (event: string, fields: DiagnosticFields) => void;
type LossStat = Pick<types.RtpStreamRecvStats, 'rid' | 'score' | 'packetsLost' | 'packetCount' | 'fractionLost'>;
type ProducerScore = Pick<types.ProducerScore, 'score'>;
type ObservedProducer = {
  kind: types.MediaKind;
  paused: boolean;
  closed: boolean;
  on(event: 'score', listener: (scores: ProducerScore[]) => void): unknown;
  getStats(): Promise<LossStat[]>;
};
type SelectedTuple = {remoteIp?: string; remotePort?: number; protocol: string};
type ObservedTransport = {
  closed: boolean;
  iceState: types.IceState;
  iceSelectedTuple?: SelectedTuple;
  on(event: 'icestatechange', listener: (state: types.IceState) => void): unknown;
  on(event: 'dtlsstatechange', listener: (state: types.DtlsState) => void): unknown;
  on(event: 'iceselectedtuplechange', listener: (tuple: SelectedTuple) => void): unknown;
};

type ObservedView = {
  rtpParameters: {codecs: {mimeType: string}[]};
  observer: {once(event: 'close', listener: () => void): unknown};
  on(event: 'trace', listener: (trace: types.ConsumerTraceEventData) => void): unknown;
  enableTraceEvent(types: ['pli', 'fir']): Promise<void>;
};

const mediaGapMs = 1500;
const stuckGapMs = 2000;
const poorScore = 7;
const lossLogIntervalMs = 30_000;
const clientCloseReasons = new Set(['leave', 'rebuild', 'authority_closed']);

export class CloseCauses<Socket extends WeakKey> {
  private readonly causes = new WeakMap<Socket, string>();

  record(socket: Socket, cause: string) {
    if (!this.causes.has(socket)) this.causes.set(socket, cause);
  }

  describe(socket: Socket, code: number, reason: string) {
    const cause = this.causes.get(socket);
    if (cause) return {code, closed_by: 'gateway', cause};
    if (code === 1006) return {code, closed_by: 'lost'};
    return {code, closed_by: 'client', cause: clientCloseReasons.has(reason) ? reason : undefined};
  }
}

export class MediaGapDetector {
  private bytes?: number;
  private lastAt = 0;
  private flowing = false;
  private stalled = false;

  constructor(private readonly log: Log) {}

  observe(bytes: number, expected: boolean, now: number) {
    if (!expected) {
      this.bytes = undefined;
      this.flowing = this.stalled = false;
      return;
    }
    if (this.bytes === undefined) {
      this.bytes = bytes;
      this.lastAt = now;
      return;
    }
    if (bytes !== this.bytes) {
      if (this.stalled) this.log('media_gap_end', {gap_ms: Math.round(now - this.lastAt)});
      this.bytes = bytes;
      this.lastAt = now;
      this.flowing = true;
      this.stalled = false;
    } else if (this.flowing && !this.stalled && now - this.lastAt >= mediaGapMs) {
      this.stalled = true;
      this.log('media_gap_start', {});
    }
  }
}

export function watchTransport(transport: ObservedTransport, log: Log, now = () => performance.now()) {
  let tuple = transport.iceSelectedTuple;
  let lostAt: number | undefined;
  transport.on('icestatechange', state => {
    if (transport.closed) return;
    if (state === 'disconnected') {
      lostAt = now();
      log('media_disconnected', {});
    } else if (lostAt !== undefined && (state === 'connected' || state === 'completed')) {
      log('media_reconnected', {down_ms: Math.round(now() - lostAt)});
      lostAt = undefined;
    }
  });
  transport.on('dtlsstatechange', state => {
    if (state === 'failed') log('media_dtls_failed', {});
  });
  transport.on('iceselectedtuplechange', next => {
    const previous = tuple;
    tuple = next;
    if (!previous || transport.closed) return;
    log('media_path_changed', {
      protocol: next.protocol,
      address_changed: previous.remoteIp !== next.remoteIp,
      protocol_changed: previous.protocol !== next.protocol,
    });
  });
}

type ScoredProducer = Pick<ObservedProducer, 'paused' | 'closed'> & {score: ProducerScore[]};

const bestScore = (scores: ProducerScore[]) => Math.max(0, ...scores.map(entry => entry.score));

export function publicationQuality(producers: ScoredProducer[]) {
  let active = 0, degraded = 0;
  for (const producer of producers) {
    const score = producer.closed || producer.paused ? 0 : bestScore(producer.score);
    if (score > 0) active++;
    if (score > 0 && score < poorScore) degraded++;
  }
  return {active, degraded};
}

export function watchLoss(producer: ObservedProducer, source: string, log: Log, now = () => performance.now()) {
  let loggedAt = -Infinity;
  producer.on('score', scores => {
    const best = bestScore(scores);
    if (best === 0 || best >= poorScore || producer.paused || now() - loggedAt < lossLogIntervalMs) return;
    loggedAt = now();
    void producer.getStats().then(stats => {
      if (producer.closed) return;
      const stream = stats.reduce<LossStat | undefined>((top, entry) => !top || entry.score > top.score ? entry : top, undefined);
      if (stream) log('media_loss', {
        source, rid: stream.rid, score: stream.score,
        loss_percent: Math.round(stream.fractionLost / 256 * 1000) / 10,
        packets_lost: stream.packetsLost, packets_received: stream.packetCount,
      });
    }).catch(() => {});
  });
}

export function watchScreenView(view: ObservedView, log: Log, now = () => performance.now()) {
  const startedAt = now();
  let requests = 0, stuckMs = 0, askedAt = -Infinity;
  let previous: types.ConsumerTraceEventData | undefined;
  view.on('trace', trace => {
    if (trace === previous) return;
    previous = trace;
    const at = now();
    if (at - askedAt <= stuckGapMs) stuckMs += at - askedAt;
    askedAt = at;
    requests++;
  });
  view.observer.once('close', () => log('screen_view_end', {
    codec: view.rtpParameters.codecs[0]?.mimeType, view_ms: Math.round(now() - startedAt),
    picture_requests: requests, stuck_ms: Math.round(stuckMs),
  }));
  view.enableTraceEvent(['pli', 'fir']).catch(() => {});
}
