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
type Known<Row> = {row: Row; flags: number};

const producerFlags = (row: HealthProducer) => (row.expected ? 1 : 0) | (row.paused ? 2 : 0);
const bit = (value: boolean): 0 | 1 => value ? 1 : 0;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export function summarizeIngress(rows: readonly StatRow[], withScore: boolean): Pick<HealthProducer, 'packets' | 'score'> {
  const packets = rows.flatMap(row => row.type === 'inbound-rtp' && finite(row.packetsReceived) ? [row.packetsReceived] : []);
  const scores = withScore ? rows.flatMap(row => finite(row.score) ? [row.score] : []) : [];
  return {
    packets: packets.length ? packets.reduce((total, value) => total + value, 0) : undefined,
    score: scores.length ? Math.min(...scores) : undefined,
  };
}

function diff<Row extends {id: string}>(known: Known<Row>[], rows: readonly Row[], flagsOf: (row: Row) => number) {
  const incoming = new Map(rows.map(row => [row.id, row]));
  const drop: number[] = [], flags: number[] = [], kept: Known<Row>[] = [];
  known.forEach((entry, index) => {
    const row = incoming.get(entry.row.id);
    if (!row) { drop.push(index); return; }
    incoming.delete(entry.row.id);
    const next = flagsOf(row);
    if (next !== entry.flags) flags.push(kept.length, next);
    kept.push({row, flags: next});
  });
  const added = [...incoming.values()].map(row => ({row, flags: flagsOf(row)}));
  return {drop, flags, added, next: [...kept, ...added]};
}

export class HealthFeed {
  private seq = 0;
  private producers: Known<HealthProducer>[] = [];
  private consumers: Known<HealthConsumer>[] = [];
  private packets = new Map<string, number>();
  private scores = new Map<string, number>();

  next(since: number, connection: string, producerRows: readonly HealthProducer[], consumerRows: readonly HealthConsumer[]): HealthDelta {
    const continues = since > 0 && since === this.seq;
    if (!continues) {
      this.producers = [];
      this.consumers = [];
      this.packets.clear();
      this.scores.clear();
    }
    const delta: HealthDelta = {seq: ++this.seq};
    if (continues) delta.base = since;
    else delta.me = connection;

    const producers = diff(this.producers, producerRows, producerFlags);
    if (producers.drop.length) delta.drop = producers.drop;
    if (producers.flags.length) delta.flags = producers.flags;
    if (producers.added.length) delta.add = producers.added.map(({row, flags}) => [row.id, row.connection, bit(row.kind === 'video'), flags]);
    this.producers = producers.next;

    const consumers = diff(this.consumers, consumerRows, row => bit(row.paused));
    if (consumers.drop.length) delta.consumerDrop = consumers.drop;
    if (consumers.flags.length) delta.consumerFlags = consumers.flags;
    if (consumers.added.length) delta.consumerAdd = consumers.added.map(({row}) => [row.id, bit(row.paused)]);
    this.consumers = consumers.next;

    const packets = new Map<string, number>(), scores = new Map<string, number>(), changedScores: number[] = [];
    let moved = false;
    const rx = this.producers.map(({row}, index) => {
      if (row.score !== undefined) scores.set(row.id, row.score);
      if (row.score !== this.scores.get(row.id)) changedScores.push(index, row.score ?? -1);
      if (row.packets !== this.packets.get(row.id)) moved = true;
      if (row.packets === undefined) return null;
      packets.set(row.id, row.packets);
      return row.packets - (this.packets.get(row.id) ?? 0);
    });
    if (moved) delta.rx = rx;
    if (changedScores.length) delta.scores = changedScores;
    this.packets = packets;
    this.scores = scores;
    return delta;
  }
}
