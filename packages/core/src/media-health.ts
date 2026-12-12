import type {MediaHealthState} from './index.js';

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
  record(id: string, action: SenderRepair | ReceiverRepair | 'exhausted'): void;
  exhausted(): void;
};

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

  constructor(private readonly adapters: Adapters<Source, P, C>) {}

  get lastEvidence() { return this.evidenceSnapshot; }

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

  reset() {
    ++this.epoch;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopVisible?.();
    this.stopVisible = undefined;
    this.paths.clear();
    this.seen.clear();
    this.ingress.clear();
    this.evidenceSnapshot = undefined;
  }

  private resetForHidden() {
    for (const path of this.paths.values()) {
      path.flat = 0;
      path.moving = 0;
      path.packets = undefined;
      path.healthySince = undefined;
      if (path.state !== 'exhausted') path.state = 'unknown';
    }
    this.ingress.clear();
  }

  start(generation: number) {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopVisible?.();
    this.stopVisible = undefined;
    const epoch = ++this.epoch;
    const current = () => epoch === this.epoch && this.adapters.isCurrent(generation);
    const tick = async () => {
      if (!current() || !this.adapters.isJoined()) return;
      const started = performance.now();
      try { await this.adapters.measure('health', 'sample', () => this.sample(generation)); }
      catch { }
      if (!current()) return;
      if (this.adapters.hidden()) this.resetForHidden();
      this.adapters.onUpdate();
      if (!current()) return;
      if (this.adapters.hidden() && this.adapters.onVisible) {
        this.stopVisible?.();
        let active = true;
        const stop = this.adapters.onVisible(() => {
          if (!active || this.adapters.hidden()) return;
          active = false;
          this.stopVisible?.();
          this.stopVisible = undefined;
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
    if (adapters.hidden()) {
      this.resetForHidden();
      return;
    }
    const consumers = adapters.consumers(), publications = adapters.publications();
    const inventory = [...consumers];
    let evidence: Evidence | undefined;
    try { evidence = await adapters.evidence(); } catch {}
    if (!adapters.isCurrent(generation)) return;
    if (adapters.hidden()) {
      this.resetForHidden();
      return;
    }
    this.evidenceSnapshot = evidence;

    for (const [source, producer] of publications) {
      const ingress = sourceCounters(evidence?.producers.find(p => p.id === producer.id)?.stats ?? [], 'inbound-rtp').packetsReceived;
      const rows = typeof ingress === 'number' ? [] : await this.readStats(producer);
      if (!adapters.isCurrent(generation)) return;
      if (adapters.hidden()) {
        this.resetForHidden();
        return;
      }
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

    if (evidence) {
      const [recv, recvAudio] = adapters.receiveTransports();
      const [videoRows, audioRows] = await Promise.all([
        recv ? this.readStats(recv) : [],
        recvAudio ? this.readStats(recvAudio) : [],
      ]);
      if (!adapters.isCurrent(generation)) return;
      if (adapters.hidden()) {
        this.resetForHidden();
        return;
      }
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
        if (!adapters.isCurrent(generation)) return;
        if (adapters.hidden()) {
          this.resetForHidden();
          return;
        }
        const rtp = rows.find(row => row.type === 'inbound-rtp');
        const minIngressPackets = consumer.kind === 'video' ? 2 : 5;
        const eligible = !producer.paused && typeof packets === 'number' && typeof previous === 'number' && packets - previous > minIngressPackets;
        const paused = evidence.consumers.find(c => c.id === consumer.id)?.paused === true;
        const count = (consumer.kind === 'video' ? rtp?.framesDecoded : rtp?.packetsReceived)
          ?? ((paused || consumer.track.muted) ? 0 : undefined);
        const path = this.observeHealth(consumer.id, count, eligible, 'receiver', adapters.receiveSlot(consumer.kind));

        path.maxAttempts = consumer.kind === 'video' ? 3 : 4;
        if (path.flat < (path.confirmed ? 2 : 6) || path.attempts >= path.maxAttempts || consumers.get(producer.id) !== consumer) continue;
        this.beginRepair(path);
        const action = consumer.kind === 'video' && path.attempts === 1 ? 'request_keyframe'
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
    adapters.finishSample();
  }

  private beginRepair(path: Path) {
    path.flat = 0;
    path.state = 'recovering';
    path.confirmed = true;
    path.attempts++;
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
        path.reported=true;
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
