import {test} from 'node:test';
import assert from 'node:assert/strict';
import {HealthEvidence} from '../packages/core/src/health-evidence.js';
import {HealthFeed, summarizeIngress, type HealthConsumer, type HealthProducer} from '../packages/server/src/health-feed.js';

const camera = (id: string, extra: Partial<HealthProducer> = {}): HealthProducer =>
  ({id, connection: `connection-${id}`, kind: 'video', expected: true, paused: false, packets: 100, ...extra});
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function linked() {
  const feed = new HealthFeed(), evidence = new HealthEvidence();
  const poll = (producers: HealthProducer[], consumers: HealthConsumer[] = []) => {
    const reply = wire(feed.next(evidence.request.since, 'me', producers, consumers));
    return {reply, bytes: JSON.stringify(reply).length, seen: evidence.apply(reply)};
  };
  const expected = (rows: HealthProducer[]) => rows.map(row => {
    const stats: Record<string, unknown> = {type: 'inbound-rtp'};
    if (row.packets !== undefined) stats.packetsReceived = row.packets;
    if (row.score !== undefined) stats.score = row.score;
    return {id: row.id, connection: row.connection, kind: row.kind, expected: row.expected, paused: row.paused,
      stats: row.packets === undefined && row.score === undefined ? [] : [stats]};
  });
  return {feed, evidence, poll, expected};
}

test('health deltas rebuild the exact evidence through joins, leaves, flags, resets and gaps', () => {
  const {poll, expected} = linked();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'], packets = new Map(ids.map(id => [id, 0]));
  let random = 7;
  const next = (limit: number) => (random = random * 48271 % 2147483647) % limit;
  for (let round = 0; round < 400; round++) {
    const producers = ids.filter(() => next(5) > 0).sort(() => next(3) - 1).map(id => {
      packets.set(id, next(20) ? packets.get(id)! + next(40) : 0);
      return camera(id, {expected: next(4) > 0, paused: next(6) === 0, packets: next(9) ? packets.get(id) : undefined, score: next(3) ? next(11) : undefined});
    });
    const consumers = ids.filter(() => next(3) > 0).map(id => ({id: `consumer-${id}`, paused: next(2) === 0}));
    const {seen} = poll(producers, consumers);
    const sort = <T extends {id: string}>(rows: T[]) => [...rows].sort((left, right) => left.id.localeCompare(right.id));
    assert.equal(seen.connection, 'me');
    assert.deepEqual(sort(seen.producers), sort(expected(producers)), `round ${round}`);
    assert.deepEqual(sort(seen.consumers), sort(consumers), `round ${round}`);
  }
});

test('a steady sixteen camera poll costs a small fraction of the full evidence', () => {
  const {poll} = linked();
  const rows = (packets: number) => Array.from({length: 16}, (_, index) => camera(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, {packets}));
  const consumers = rows(0).map(row => ({id: `consumer-${row.id}`, paused: false}));
  const first = poll(rows(100), consumers), steady = poll(rows(130), consumers), silent = poll(rows(130), consumers);
  assert.ok(steady.bytes * 20 < first.bytes, `${steady.bytes} of ${first.bytes}`);
  assert.deepEqual(silent.reply, {seq: 3, base: 2});
});

test('a lost reply makes the next poll start again in full', () => {
  const {feed, evidence, poll} = linked();
  poll([camera('a')]);
  feed.next(evidence.request.since, 'me', [camera('a', {packets: 150})], []);
  const recovered = poll([camera('a', {packets: 170})]);
  assert.equal(recovered.reply.base, undefined);
  assert.equal(recovered.seen.producers[0].stats[0].packetsReceived, 170);
  assert.throws(() => evidence.apply({seq: 9, base: 1}), /out of sequence/);
  assert.equal(evidence.request.since, 0);
});

test('evidence from a gateway without deltas passes through untouched', () => {
  const full = {connection: 'me', producers: [], consumers: []};
  assert.equal(new HealthEvidence().apply(full), full);
});

test('ingress sums received packets and keeps the worst score only when asked', () => {
  const rows = [{type: 'inbound-rtp', packetsReceived: 4, score: 9}, {type: 'inbound-rtp', packetsReceived: 6, score: 3}, {type: 'other', packetsReceived: 90, score: 10}];
  assert.deepEqual(summarizeIngress(rows, true), {packets: 10, score: 3});
  assert.deepEqual(summarizeIngress(rows, false), {packets: 10, score: undefined});
  assert.deepEqual(summarizeIngress([], true), {packets: undefined, score: undefined});
});
