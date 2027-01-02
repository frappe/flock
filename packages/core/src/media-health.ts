import type {MediaHealthState} from './engine.js';

type StatsSource = {getStats(): Promise<RTCStatsReport>};
type Sender = StatsSource & {id: string; track: unknown};
type Receiver = StatsSource & {
  id: string;
  kind: string;
  track: {id: string; muted: boolean};
  rtpParameters: {encodings?: {ssrc?: number}[]};
};
type ReceiveSlot = 'recv' | 'recv-audio';

const counterFields = [
  'packetsLost',
  'packetsSent',
  'bytesSent',
  'packetsReceived',
  'bytesReceived',
  'jitter',
  'roundTripTime',
  'freezeCount',
  'totalFreezesDuration',
  'framesEncoded',
  'framesDecoded',
  'totalAudioEnergy',
] as const;
type CounterField = typeof counterFields[number];
export type ConnectionQuality = 'excellent' | 'good' | 'fair' | 'poor' | 'unknown';
export type ConnectionQualitySnapshot = { readonly quality: ConnectionQuality; readonly score: number };
const UNKNOWN_QUALITY: ConnectionQualitySnapshot = Object.freeze({ quality: 'unknown', score: 0 });
const QUALITY_BY_SCORE: readonly ConnectionQuality[] = ['unknown', 'poor', 'fair', 'good', 'excellent'];
export type StatsRow = {
  id?: string;
  type?: string;
  kind?: string;
  isRemote?: boolean;
  ssrc?: number;
  trackIdentifier?: string;
  selectedCandidatePairId?: string;
  selected?: boolean;
  nominated?: boolean;
  state?: string;
  localCandidateId?: string;
  remoteCandidateId?: string;
  candidateType?: string;
  protocol?: string;
  usernameFragment?: string;
  port?: number;
  currentRoundTripTime?: number; framesDropped?: number; score?: number; fractionLost?: number;
} & Partial<Record<CounterField, number>>;

export type SenderRepair = 'replace_track' | 'restart_send_ice' | 'republish' | 'replace_send_transport';
export type ReceiverRepair = 'request_keyframe' | 'recreate_consumer' | 'replace_recv_transport';
export type ProducerEvidence = {
  id: string;
  connection: string;
  kind: 'audio' | 'video';
  expected?: boolean;
  paused?: boolean;
  stats: StatsRow[];
};

export type Evidence = {
  connection: string;
  producers: ProducerEvidence[];
  consumers: {id: string; paused: boolean}[];
};

type Path = {
  since: number;
  healthySince?: number;
  slot?: 'send' | ReceiveSlot;
  packets?: number;
  flat: number;
  moving: number;
  attempts: number;
  started?: boolean;
  confirmed?: boolean;
  maxAttempts?: number;
  reported?: boolean;
  exhaustedAt?: number;
  reset?: boolean;
  counterOrigin?: string;
  expectedActivity?: 'active' | 'unknown';
  state: MediaHealthState;
};

type Adapters<Source, P extends Sender, C extends Receiver> = {
  isCurrent(generation: number): boolean;
  isJoined(): boolean;
  hidden(): boolean;
  onVisible?: (resume: () => void) => () => void;
  evidence(): Promise<Evidence>;
  publications(): ReadonlyMap<Source, P>;
  consumers(): ReadonlyMap<string, C>;
  receiveTransports(): readonly [StatsSource | undefined, StatsSource | undefined];
  receiveSlot(kind: string): ReceiveSlot;
  sourceActive(producer: P): boolean;
  policyPaused(producerId: string): boolean;
  tombstoned(producerId: string): boolean;
  subscribe(producer: ProducerEvidence): void;
  closeConsumer(producerId: string, consumer: C): Promise<unknown>;
  repairSender(action: SenderRepair, source: Source, producer: P, track: NonNullable<P['track']>, generation: number): Promise<P | undefined>;
  repairReceiver(action: ReceiverRepair, producer: ProducerEvidence, consumer: C, generation: number): Promise<C | undefined>;
  onSlotHealthy?(slot: 'send' | ReceiveSlot): void;
  healthyResetMs?: number;
  now?: () => number;
  finishSample(): void;
  measure<T>(id: string, phase: string, work: () => Promise<T>): Promise<T>;
  observeStats(rows: StatsRow[]): void;
  onUpdate(): void;
  onConnectionQuality?: (snapshot: ConnectionQualitySnapshot) => void;
  record(id: string, action: SenderRepair | ReceiverRepair | 'exhausted'): void;
  exhausted(): void;
};

const exhaustedRetryMs = 15_000;
const senderRepairs = ['replace_track', 'restart_send_ice', 'republish', 'replace_send_transport'] as const;

export class MediaHealth<Source, P extends Sender, C extends Receiver> {
  private paths = new Map<string, Path>();
  private ingress = new Map<string, number>();
  private seen = new Set<string>();
  private reads = new WeakMap<StatsSource, Promise<StatsRow[]>>();
  private evidenceSnapshot?: Evidence;
  private timer?: ReturnType<typeof setTimeout>;
  private stopVisible?: () => void;
  private epoch = 0;
  private qualitySnapshot: ConnectionQualitySnapshot = UNKNOWN_QUALITY;
  private prevStreams?: Map<string, { received: number; lost: number }>;

  constructor(private readonly adapters: Adapters<Source, P, C>) {}

  get lastEvidence() { return this.evidenceSnapshot; }

  connectionQuality(): ConnectionQualitySnapshot { return this.qualitySnapshot; }
  private setConnectionQuality(next: ConnectionQualitySnapshot) {
    if (next.score === this.qualitySnapshot.score && next.quality === this.qualitySnapshot.quality) return;
    this.adapters.onConnectionQuality?.(this.qualitySnapshot = Object.freeze({ quality: next.quality, score: next.score }));
  }

  snapshot() {
    return [...this.paths].map(([id, path]) => ({
      id, state: path.state, attempts: path.attempts, packets: path.packets, expectedActivity: path.expectedActivity,
    }));
  }

  noteSubscription(id: string) {
    this.seen.add(id);
  }

  clearSubscriptions() {
    this.seen.clear();
  }

  forgetPath(id: string) {
    this.paths.delete(id);
  }

  demandChanged(producerId: string, selected: boolean, consumerId?: string) {
    this.ingress.delete(producerId);
    if (consumerId !== undefined) this.forgetPath(consumerId);
    else if (selected) this.seen.delete(producerId);
  }

  private stopSchedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopVisible?.();
    this.stopVisible = undefined;
  }

  reset() {
    ++this.epoch;
    this.stopSchedule();
    this.paths.clear();
    this.seen.clear();
    this.ingress.clear();
    this.evidenceSnapshot = undefined;
    this.prevStreams = undefined; this.setConnectionQuality(UNKNOWN_QUALITY);
  }
  stop() { this.reset(); }

  private resetIfHidden() {
    if (!this.adapters.hidden()) return false;
    for (const path of this.paths.values()) {
      path.flat = path.moving = 0;
      path.packets = path.healthySince = undefined;
      if (path.state !== 'exhausted') path.state = 'unknown';
    }
    this.ingress.clear();
    this.prevStreams = undefined;
    return true;
  }

  start(generation: number) {
    this.stopSchedule();
    const epoch = ++this.epoch;
    const current = () => epoch === this.epoch && this.adapters.isCurrent(generation);
    const tick = async () => {
      if (!current() || !this.adapters.isJoined()) return;
      const started = performance.now();
      try { await this.adapters.measure('health', 'sample', () => this.sample(generation)); }
      catch { }
      if (!current()) return;
      this.resetIfHidden();
      this.adapters.onUpdate();
      if (!current()) return;
      if (this.adapters.hidden() && this.adapters.onVisible) {
        this.stopVisible?.();
        let active = true;
        const stop = this.adapters.onVisible(() => {
          if (!active || this.adapters.hidden()) return;
          active = false;
          this.stopSchedule();
          if (current()) void tick();
        });
        if (active) this.stopVisible = stop;
        else stop();
        return;
      }
      this.timer = setTimeout(tick, Math.max(0, 500 - (performance.now() - started)));
    };
    this.timer = setTimeout(tick, 500);
  }

  async readStats(media: StatsSource): Promise<StatsRow[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = this.reads.get(media);
    if (!pending) {
      pending = media.getStats().then(report => [...report.values()]).catch(() => []);
      this.reads.set(media, pending);
      const read = pending;
      void pending.finally(() => { if (this.reads.get(media) === read) this.reads.delete(media); });
    }
    try {
      const rows = await this.adapters.measure('id' in media ? String(media.id) : 'native', 'native_stats',
        () => Promise.race([pending!, new Promise<StatsRow[]>(resolve => { timer = setTimeout(() => resolve([]), 1500); })]));
      this.adapters.observeStats(rows);
      return rows;
    } catch { return []; }
    finally { clearTimeout(timer); }
  }

  async sample(generation: number) {
    const {adapters} = this;
    if (this.resetIfHidden()) return;
    const consumers = adapters.consumers(), publications = adapters.publications();
    const inventory = [...consumers];
    let evidence: Evidence | undefined;
    try { evidence = await adapters.evidence(); } catch {}
    if (!adapters.isCurrent(generation) || this.resetIfHidden()) return;
    this.evidenceSnapshot = evidence;

    const senderRows: StatsRow[] = [];
    for (const [source, producer] of publications) {
      const ingress = sourceCounters(evidence?.producers.find(p => p.id === producer.id)?.stats ?? [], 'inbound-rtp').packetsReceived;
      const rows = typeof ingress === 'number' ? [] : await this.readStats(producer);
      if (!adapters.isCurrent(generation) || this.resetIfHidden()) return;
      if (rows.length) senderRows.push(...rows);
      const sender = sourceCounters(rows, 'outbound-rtp');
      const active = adapters.sourceActive(producer);
      const path = this.observeHealth(producer.id, ingress ?? sender.packetsSent, active, typeof ingress === 'number' ? 'ingress' : 'sender', 'send');

      if (path.flat < (path.confirmed ? (path.attempts === 3 ? 1 : 2) : 6)
        || path.attempts >= 4 || publications.get(source) !== producer) continue;
      this.beginRepair(path);
      const action = senderRepairs[path.attempts - 1];
      adapters.record(producer.id, action);
      const track = producer.track;
      if (!track) continue;
      const replacement = await adapters.repairSender(action, source, producer, track, generation);
      if (replacement) this.carryPath(replacement.id, path);
      if (action === 'replace_send_transport') return;
    }

    let videoRows: StatsRow[] = [], audioRows: StatsRow[] = [];
    if (evidence) {
      const [recv, recvAudio] = adapters.receiveTransports();
      [videoRows, audioRows] = await Promise.all([
        recv ? this.readStats(recv) : [],
        recvAudio ? this.readStats(recvAudio) : [],
      ]);
      if (!adapters.isCurrent(generation) || this.resetIfHidden()) return;
      for (const producer of evidence.producers) {
        if (producer.connection === evidence.connection || adapters.policyPaused(producer.id)) continue;
        if (producer.expected === false) {
          const consumer = consumers.get(producer.id);
          if (consumer) this.forgetPath(consumer.id);
          continue;
        }
        const packets = sourceCounters(producer.stats, 'inbound-rtp').packetsReceived;
        const previous = this.ingress.get(producer.id);
        if (typeof packets === 'number') this.ingress.set(producer.id, packets);
        if (!this.seen.has(producer.id) && !adapters.tombstoned(producer.id)) adapters.subscribe(producer);
        const consumer = consumers.get(producer.id);
        if (!consumer) continue;
        const ssrcs = new Set(consumer.rtpParameters.encodings?.flatMap(e => typeof e.ssrc === 'number' ? [e.ssrc] : []) ?? []);
        const receiveRows = adapters.receiveSlot(consumer.kind) === 'recv-audio' ? audioRows : videoRows;
        const rows = receiveRows.length ? receiveRows.filter(row => row.type === 'inbound-rtp'
          && ((row.ssrc !== undefined && ssrcs.has(row.ssrc)) || row.trackIdentifier === consumer.track.id)) : await this.readStats(consumer);
        if (!adapters.isCurrent(generation) || this.resetIfHidden()) return;
        const rtp = rows.find(row => row.type === 'inbound-rtp');
        const minIngressPackets = consumer.kind === 'video' ? 2 : 5;
        const eligible = !producer.paused && typeof packets === 'number' && typeof previous === 'number' && packets - previous > minIngressPackets;
        const paused = evidence.consumers.find(c => c.id === consumer.id)?.paused === true;
        const count = (consumer.kind === 'video' ? rtp?.framesDecoded : rtp?.packetsReceived)
          ?? ((paused || consumer.track.muted) ? 0 : undefined);
        const path = this.observeHealth(consumer.id, count, eligible, 'receiver', adapters.receiveSlot(consumer.kind));

        path.maxAttempts = consumer.kind === 'video' ? 3 : 4;
        const spent = path.attempts >= path.maxAttempts;
        if (path.flat < (path.confirmed ? 2 : 6) || (spent && !this.retryDue(path)) || consumers.get(producer.id) !== consumer) continue;
        if (!spent) this.beginRepair(path);
        const action = spent ? 'recreate_consumer' : consumer.kind === 'video' && path.attempts === 1 ? 'request_keyframe'
          : path.attempts === path.maxAttempts ? 'replace_recv_transport' : 'recreate_consumer';
        adapters.record(consumer.id, action);
        const replacement = await adapters.repairReceiver(action, producer, consumer, generation);
        if (!adapters.isCurrent(generation)) return;
        if (replacement) this.carryPath(replacement.id, path);
        if (action === 'replace_recv_transport') return;
      }
      const current = new Set([...publications.values(), ...consumers.values()].map(media => media.id));
      for (const id of this.paths.keys()) if (!current.has(id)) this.forgetPath(id);
      const known = new Set(evidence.producers.map(p => p.id));
      for (const [id, consumer] of inventory) {
        if (!known.has(id) && !adapters.policyPaused(id) && consumers.get(id) === consumer) await adapters.closeConsumer(id, consumer);
      }
      for (const id of this.ingress.keys()) if (!known.has(id)) this.ingress.delete(id);
      for (const id of this.seen) if (!known.has(id)) this.seen.delete(id);
      const now = adapters.now?.() ?? Date.now();
      const resetMs = adapters.healthyResetMs ?? 30_000;
      const bySlot = new Map<'send' | ReceiveSlot, Path[]>([
        ['send', []],
        ['recv', []],
        ['recv-audio', []],
      ]);
      for (const path of this.paths.values()) {
        if (!path.slot || path.expectedActivity !== 'active') continue;
        bySlot.get(path.slot)!.push(path);
      }
      for (const [slot, paths] of bySlot) {
        if (paths.every(p => p.state === 'healthy' && p.healthySince !== undefined && now - p.healthySince >= resetMs)) {
          adapters.onSlotHealthy?.(slot);
        }
      }
    }
    const qualityRows = [...senderRows, ...videoRows, ...audioRows];
    const localProducers = evidence?.producers.filter(p => p.connection === evidence.connection);
    this.setConnectionQuality(computeConnectionQuality({ rows: qualityRows, producers: localProducers, pathStates: [...this.paths.values()].map(p => p.state), prevStreams: this.prevStreams }));
    this.prevStreams = collectInboundCounters(qualityRows);
    adapters.finishSample();
  }

  private beginRepair(path: Path) {
    path.flat = 0;
    path.state = 'recovering';
    path.confirmed = true;
    path.attempts++;
  }

  private retryDue(path: Path) {
    const now = this.adapters.now?.() ?? Date.now();
    if (path.exhaustedAt === undefined || now - path.exhaustedAt < exhaustedRetryMs) return false;
    path.exhaustedAt = now;
    path.flat = 0;
    return true;
  }

  private carryPath(id: string, path: Path) {
    this.paths.set(id, {...path, packets: undefined, since: this.adapters.now?.() ?? Date.now()});
  }

  private observeHealth(id:string, packets:number|undefined, eligible:boolean, counterOrigin="receiver", slot?:'send'|ReceiveSlot) {
    const now=this.adapters.now?.()??Date.now();
    let path=this.paths.get(id);
    if(!path){path={since:now,flat:0,moving:0,attempts:0,state:"checking",slot};this.paths.set(id,path);}
    if(slot)path.slot=slot;
    if(typeof packets==="number" && packets>0)path.started=true;
    if(path.counterOrigin!==counterOrigin){path.counterOrigin=counterOrigin;path.packets=undefined;path.reset=false;path.flat=0;path.moving=0;}
    path.expectedActivity=eligible?"active":"unknown";
    if(typeof packets==="number" && typeof path.packets==="number" && packets<path.packets)path.reset=true;
    if(path.reset && typeof packets==="number" && typeof path.packets==="number" && packets>path.packets)path.reset=false;
    if(typeof packets!=="number" || path.packets===undefined || packets<path.packets || !eligible || path.reset){if(path.state!=="exhausted")path.state="unknown";path.flat=0;path.moving=0;path.healthySince=undefined;path.packets=packets;return path;}
    if(packets>path.packets){
      path.flat=0;
      if(++path.moving>=3){
        path.state="healthy";path.confirmed=false;
        path.healthySince??=now;
        const resetMs=this.adapters.healthyResetMs??30_000;
        if((path.attempts>0 || path.reported) && now-path.healthySince>=resetMs){
          path.attempts=0;path.reported=false;
        }
      }
    }
    else if(path.started || path.attempts>0 || now-path.since>=3000){path.moving=0;path.healthySince=undefined;path.flat++;path.state="degraded";}
    path.packets=packets;
    if(path.flat>=(path.confirmed?2:6) && path.attempts>=(path.maxAttempts??4)){
      path.state="exhausted";
      if(!path.reported){
        path.reported=true;path.exhaustedAt=now;
        this.adapters.record(id,"exhausted");this.adapters.exhausted();
      }
    }
    return path;
  }
}

export function sourceCounters(rows:StatsRow[],type:string){
  const reports=rows.filter(r=>r.type===type&&!r.isRemote);
  const result:Record<string,number|undefined>={};
  for(const field of counterFields){
    const values=reports.flatMap(r=>{
      const value=r[field];
      return typeof value==='number'&&Number.isFinite(value)?[value]:[];
    });
    result[field]=values.length?values.reduce((a,b)=>a+b,0):undefined;
  }
  return result;
}

const validNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const streamKey = (r: StatsRow, idx: number) => r.id ?? (r.ssrc !== undefined ? `ssrc:${r.ssrc}` : `idx:${idx}`);
function collectInboundCounters(rows: readonly StatsRow[]): Map<string, { received: number; lost: number }> | undefined {
  const map = new Map<string, { received: number; lost: number }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type !== 'inbound-rtp' || !validNum(r.packetsReceived)) continue;
    map.set(streamKey(r, i), { received: r.packetsReceived, lost: validNum(r.packetsLost) ? r.packetsLost : 0 });
  }
  return map.size ? map : undefined;
}
export function computeConnectionQuality(input: { rows: readonly StatsRow[]; producers?: readonly ProducerEvidence[]; pathStates?: readonly MediaHealthState[]; prevStreams?: ReadonlyMap<string, { received: number; lost: number }>; prevPackets?: { received: number; lost: number } }): ConnectionQualitySnapshot {
  const { rows, producers = [], pathStates = [], prevStreams, prevPackets } = input;
  let rttMs: number | undefined, jitterMs: number | undefined, minScore: number | undefined, maxFracLoss: number | undefined, hasMedia = false;
  let dRecv = 0, dLost = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.type === 'candidate-pair' && (r.selected || (r.nominated && r.state === 'succeeded')) && validNum(r.currentRoundTripTime)) rttMs = Math.max(rttMs ?? 0, r.currentRoundTripTime * 1000);
    else if (r.type === 'remote-inbound-rtp' || r.type === 'inbound-rtp' || r.type === 'outbound-rtp') {
      hasMedia = true;
      if (r.type === 'remote-inbound-rtp') {
        if (validNum(r.roundTripTime)) rttMs = Math.max(rttMs ?? 0, r.roundTripTime * 1000);
        if (validNum(r.fractionLost) && r.fractionLost <= 1) maxFracLoss = Math.max(maxFracLoss ?? 0, r.fractionLost);
      } else if (r.type === 'inbound-rtp' && validNum(r.packetsReceived)) {
        const prev = prevStreams?.get(streamKey(r, i)) ?? (prevStreams ? undefined : prevPackets);
        const lost = validNum(r.packetsLost) ? r.packetsLost : 0;
        const dr = r.packetsReceived - (prev?.received ?? 0), dl = lost - (prev?.lost ?? 0);
        if (dr >= 0 && dl >= 0) { dRecv += dr; dLost += dl; }
      }
      if (r.type !== 'outbound-rtp' && validNum(r.jitter)) jitterMs = Math.max(jitterMs ?? 0, r.jitter * 1000);
    }
  }
  for (const p of producers) if (!p.paused) for (const r of p.stats) if (typeof r.score === 'number' && Number.isFinite(r.score)) minScore = minScore === undefined ? r.score : Math.min(minScore, r.score);
  if (!pathStates.some(s => s !== 'unknown' && s !== 'checking') && rttMs === undefined && !hasMedia && minScore === undefined) return UNKNOWN_QUALITY;
  let score = pathStates.some(s => s === 'exhausted' || s === 'recovering') ? 1 : pathStates.some(s => s === 'degraded') ? 2 : 4;
  if (rttMs !== undefined) score = Math.min(score, rttMs >= 400 ? 1 : rttMs >= 250 ? 2 : rttMs >= 150 ? 3 : 4);
  const dTotal = dRecv + dLost;
  const loss = Math.max(maxFracLoss ?? 0, dTotal >= 10 ? dLost / dTotal : 0);
  if (loss > 0) score = Math.min(score, loss >= 0.08 ? 1 : loss >= 0.03 ? 2 : loss >= 0.01 ? 3 : 4);
  if (jitterMs !== undefined) score = Math.min(score, jitterMs >= 60 ? 2 : jitterMs >= 30 ? 3 : 4);
  if (minScore !== undefined) score = Math.min(score, minScore <= 3 ? 1 : minScore <= 6 ? 2 : minScore <= 8 ? 3 : 4);
  return Object.freeze({ quality: QUALITY_BY_SCORE[score], score });
}

export function selectCandidatePair(stats: RTCStatsReport | readonly StatsRow[], fallbackOnMissing = false) {
  const rows: readonly StatsRow[] = 'get' in stats ? [...stats.values()] : stats;
  const get = (id?: string): StatsRow | undefined =>
    id ? ('get' in stats ? stats.get(id) : rows.find(r => r.id === id)) : undefined;
  const transport = rows.find(r => r.type === 'transport' && r.selectedCandidatePairId);
  const scan = () =>
    rows.find(r => r.type === 'candidate-pair' && r.selected === true)
    ?? rows.find(r => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
  const pair = transport
    ? (get(transport.selectedCandidatePairId) ?? (fallbackOnMissing ? scan() : undefined))
    : scan();
  return { pair, local: get(pair?.localCandidateId), remote: get(pair?.remoteCandidateId) };
}
