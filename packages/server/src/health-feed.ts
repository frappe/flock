export type HealthProducer = {
  id: string;
  connection: string;
  kind: 'audio' | 'video';
  expected: boolean;
  paused: boolean;
  packets?: number;
  score?: number;
};
export type HealthConsumer = {id: string; paused: boolean};
export type HealthDelta = {
  seq: number;
  base?: number;
  me?: string;
  drop?: number[];
  add?: [id: string, connection: string, video: 0 | 1, flags: number][];
  flags?: number[];
  rx?: (number | null)[];
  scores?: number[];
  consumerDrop?: number[];
  consumerAdd?: [id: string, paused: 0 | 1][];
  consumerFlags?: number[];
};

type StatRow = {type: unknown; packetsReceived: unknown; score: unknown};
type KnownProducer = {id: string; flags: number; packets: number | undefined; score: number | undefined};
type KnownConsumer = {id: string; flags: number};

const producerFlags = (row: HealthProducer) => (row.expected ? 1 : 0) | (row.paused ? 2 : 0);
const bit = (value: boolean): 0 | 1 => value ? 1 : 0;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function summarizeIngress(rows: readonly StatRow[], withScore: boolean): Pick<HealthProducer, 'packets' | 'score'> {
  let packets = 0, hasPackets = false;
  let score = Infinity, hasScore = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.type === 'inbound-rtp' && finite(row.packetsReceived)) {
      packets += row.packetsReceived;
      hasPackets = true;
    }
    if (withScore && finite(row.score)) {
      if (row.score < score) score = row.score;
      hasScore = true;
    }
  }
  return {
    packets: hasPackets ? packets : undefined,
    score: hasScore ? score : undefined,
  };
}

function diffProducerMetrics(
  delta: HealthDelta,
  producers: readonly KnownProducer[],
  rows: readonly HealthProducer[],
  checkFlags: boolean,
): void {
  const len = producers.length;
  let flags: number[] | undefined;
  let changedScores: number[] | undefined;
  let moved = false;
  for (let i = 0; i < len; i++) {
    const known = producers[i]!;
    const row = rows[i]!;
    if (checkFlags) {
      const nextFlags = producerFlags(row);
      if (nextFlags !== known.flags) {
        (flags ??= []).push(i, nextFlags);
        known.flags = nextFlags;
      }
    }
    if (row.score !== known.score) {
      (changedScores ??= []).push(i, row.score ?? -1);
      known.score = row.score;
    }
    if (!moved && row.packets !== known.packets) moved = true;
  }
  if (flags) delta.flags = flags;
  if (moved) {
    const rx: (number | null)[] = [];
    for (let i = 0; i < len; i++) {
      const known = producers[i]!;
      const packets = rows[i]!.packets;
      if (packets === undefined) {
        rx.push(null);
        known.packets = undefined;
      } else {
        rx.push(packets - (known.packets ?? 0));
        known.packets = packets;
      }
    }
    delta.rx = rx;
  }
  if (changedScores) delta.scores = changedScores;
}

export class HealthFeed {
  private seq = 0;
  private producers: KnownProducer[] = [];
  private consumers: KnownConsumer[] = [];

  next(since: number, connection: string, producerRows: readonly HealthProducer[], consumerRows: readonly HealthConsumer[]): HealthDelta {
    const continues = since > 0 && since === this.seq;
    if (!continues) {
      this.producers = [];
      this.consumers = [];
    }
    const delta: HealthDelta = {seq: ++this.seq};
    if (continues) delta.base = since;
    else delta.me = connection;

    const pLen = producerRows.length;
    let sameProducers = continues && pLen === this.producers.length;
    if (sameProducers) {
      for (let i = 0; i < pLen; i++) {
        if (this.producers[i]!.id !== producerRows[i]!.id) { sameProducers = false; break; }
      }
    }

    if (sameProducers) {
      diffProducerMetrics(delta, this.producers, producerRows, true);
    } else {
      const incoming = new Map<string, HealthProducer>();
      for (let i = 0; i < pLen; i++) incoming.set(producerRows[i]!.id, producerRows[i]!);
      let drop: number[] | undefined;
      let flags: number[] | undefined;
      let add: [string, string, 0 | 1, number][] | undefined;
      const nextProducers: KnownProducer[] = [];
      const nextRows: HealthProducer[] = [];
      for (let i = 0; i < this.producers.length; i++) {
        const entry = this.producers[i]!;
        const row = incoming.get(entry.id);
        if (!row) { (drop ??= []).push(i); continue; }
        incoming.delete(entry.id);
        const nextFlags = producerFlags(row);
        if (nextFlags !== entry.flags) {
          (flags ??= []).push(nextProducers.length, nextFlags);
          entry.flags = nextFlags;
        }
        nextProducers.push(entry);
        nextRows.push(row);
      }
      for (const row of incoming.values()) {
        const nextFlags = producerFlags(row);
        (add ??= []).push([row.id, row.connection, bit(row.kind === 'video'), nextFlags]);
        nextProducers.push({id: row.id, flags: nextFlags, packets: undefined, score: undefined});
        nextRows.push(row);
      }
      if (drop) delta.drop = drop;
      if (flags) delta.flags = flags;
      if (add) delta.add = add;
      this.producers = nextProducers;
      diffProducerMetrics(delta, nextProducers, nextRows, false);
    }

    const cLen = consumerRows.length;
    let sameConsumers = continues && cLen === this.consumers.length;
    if (sameConsumers) {
      for (let i = 0; i < cLen; i++) {
        if (this.consumers[i]!.id !== consumerRows[i]!.id) { sameConsumers = false; break; }
      }
    }

    if (sameConsumers) {
      let cFlags: number[] | undefined;
      for (let i = 0; i < cLen; i++) {
        const known = this.consumers[i]!;
        const nextFlags = bit(consumerRows[i]!.paused);
        if (nextFlags !== known.flags) {
          (cFlags ??= []).push(i, nextFlags);
          known.flags = nextFlags;
        }
      }
      if (cFlags) delta.consumerFlags = cFlags;
    } else {
      const incoming = new Map<string, HealthConsumer>();
      for (let i = 0; i < cLen; i++) incoming.set(consumerRows[i]!.id, consumerRows[i]!);
      let cDrop: number[] | undefined;
      let cFlags: number[] | undefined;
      let cAdd: [string, 0 | 1][] | undefined;
      const nextConsumers: KnownConsumer[] = [];
      for (let i = 0; i < this.consumers.length; i++) {
        const entry = this.consumers[i]!;
        const row = incoming.get(entry.id);
        if (!row) { (cDrop ??= []).push(i); continue; }
        incoming.delete(entry.id);
        const nextFlags = bit(row.paused);
        if (nextFlags !== entry.flags) {
          (cFlags ??= []).push(nextConsumers.length, nextFlags);
          entry.flags = nextFlags;
        }
        nextConsumers.push(entry);
      }
      for (const row of incoming.values()) {
        const nextFlags = bit(row.paused);
        (cAdd ??= []).push([row.id, nextFlags]);
        nextConsumers.push({id: row.id, flags: nextFlags});
      }
      if (cDrop) delta.consumerDrop = cDrop;
      if (cFlags) delta.consumerFlags = cFlags;
      if (cAdd) delta.consumerAdd = cAdd;
      this.consumers = nextConsumers;
    }

    return delta;
  }
}
