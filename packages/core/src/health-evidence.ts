import type {Evidence, ProducerEvidence, StatsRow} from './media-health.js';

type HealthDelta = {
  seq: number;
  base?: number;
  me?: string;
  drop?: number[];
  add?: [id: string, connection: string, video: number, flags: number][];
  flags?: number[];
  rx?: (number | null)[];
  scores?: number[];
  consumerDrop?: number[];
  consumerAdd?: [id: string, paused: number][];
  consumerFlags?: number[];
};
export type HealthReply = Evidence | HealthDelta;

type ProducerRow = {id: string; connection: string; kind: 'audio' | 'video'; flags: number; packets?: number; score?: number};

const without = <T>(rows: T[], drop: number[] = []) => drop.length ? rows.filter((_, index) => !drop.includes(index)) : rows;
function eachPair(pairs: number[] | undefined, apply: (index: number, value: number) => void) {
  for (let at = 0; at + 1 < (pairs?.length ?? 0); at += 2) apply(pairs![at], pairs![at + 1]);
}

function evidenceOf(row: ProducerRow): ProducerEvidence {
  const stats: StatsRow = {type: 'inbound-rtp'};
  if (row.packets !== undefined) stats.packetsReceived = row.packets;
  if (row.score !== undefined) stats.score = row.score;
  return {
    id: row.id, connection: row.connection, kind: row.kind, expected: (row.flags & 1) === 1, paused: (row.flags & 2) === 2,
    stats: row.packets === undefined && row.score === undefined ? [] : [stats],
  };
}

export class HealthEvidence {
  private seq = 0;
  private connection = '';
  private producers: ProducerRow[] = [];
  private consumers: {id: string; paused: boolean}[] = [];

  get request() { return {detail: 'health', since: this.seq}; }

  reset() {
    this.seq = 0;
    this.connection = '';
    this.producers = [];
    this.consumers = [];
  }

  apply(reply: HealthReply): Evidence {
    if (!('seq' in reply)) return reply;
    if (reply.base === undefined) {
      this.reset();
      this.connection = reply.me ?? '';
    } else if (reply.base !== this.seq) {
      this.reset();
      throw new Error('Health evidence is out of sequence');
    }
    this.seq = reply.seq;
    this.producers = without(this.producers, reply.drop);
    for (const [id, connection, video, flags] of reply.add ?? []) this.producers.push({id, connection, kind: video ? 'video' : 'audio', flags});
    eachPair(reply.flags, (index, flags) => { const row = this.producers[index]; if (row) row.flags = flags; });
    eachPair(reply.scores, (index, score) => { const row = this.producers[index]; if (row) row.score = score < 0 ? undefined : score; });
    reply.rx?.forEach((received, index) => {
      const row = this.producers[index];
      if (row) row.packets = received === null ? undefined : (row.packets ?? 0) + received;
    });
    this.consumers = without(this.consumers, reply.consumerDrop);
    for (const [id, paused] of reply.consumerAdd ?? []) this.consumers.push({id, paused: paused === 1});
    eachPair(reply.consumerFlags, (index, paused) => { const row = this.consumers[index]; if (row) row.paused = paused === 1; });
    return {connection: this.connection, producers: this.producers.map(evidenceOf), consumers: this.consumers.map(row => ({...row}))};
  }
}
