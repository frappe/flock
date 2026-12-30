import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {setImmediate as turn} from 'node:timers/promises';
import {CloseCauses, MediaGapDetector, publicationQuality, watchLoss, watchScreenView, watchTransport, type DiagnosticFields} from '../packages/server/src/connection-diagnostics.js';

function recorder() {
  const rows: [string, DiagnosticFields][] = [];
  return {rows, log: (event: string, fields: DiagnosticFields) => { rows.push([event, fields]); }};
}

test('a media gap is reported once with its duration', () => {
  const {rows, log} = recorder();
  const gaps = new MediaGapDetector(log);
  gaps.observe(100, true, 0);
  gaps.observe(200, true, 500);
  gaps.observe(200, true, 1500);
  assert.deepEqual(rows, []);
  gaps.observe(200, true, 2000);
  gaps.observe(200, true, 2500);
  gaps.observe(300, true, 3500);
  assert.deepEqual(rows, [['media_gap_start', {}], ['media_gap_end', {gap_ms: 3000}]]);
});

test('muting and media that never started are not gaps', () => {
  const {rows, log} = recorder();
  const gaps = new MediaGapDetector(log);
  gaps.observe(0, true, 0);
  gaps.observe(0, true, 10_000);
  gaps.observe(50, true, 10_500);
  gaps.observe(50, false, 11_000);
  gaps.observe(50, false, 20_000);
  gaps.observe(50, true, 20_500);
  gaps.observe(50, true, 25_000);
  assert.deepEqual(rows, []);
});

test('transport changes are reported without network addresses', () => {
  const {rows, log} = recorder();
  let at = 0;
  const transport = Object.assign(new EventEmitter(), {closed: false, iceState: 'new' as const, iceSelectedTuple: undefined});
  watchTransport(transport, log, () => at);
  transport.emit('iceselectedtuplechange', {remoteIp: '192.0.2.1', remotePort: 1, protocol: 'udp'});
  transport.emit('icestatechange', 'connected');
  assert.deepEqual(rows, []);
  transport.emit('iceselectedtuplechange', {remoteIp: '192.0.2.2', remotePort: 1, protocol: 'udp'});
  transport.emit('icestatechange', 'disconnected');
  at = 4000;
  transport.emit('icestatechange', 'connected');
  transport.emit('dtlsstatechange', 'failed');
  assert.deepEqual(rows, [
    ['media_path_changed', {protocol: 'udp', address_changed: true, protocol_changed: false}],
    ['media_disconnected', {}],
    ['media_reconnected', {down_ms: 4000}],
    ['media_dtls_failed', {}],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /192\.0\.2/);
});

test('loss is read only when the best stream scores poorly, and is rate limited', async () => {
  const {rows, log} = recorder();
  let at = 0, reads = 0;
  const producer = Object.assign(new EventEmitter(), {
    kind: 'video' as const, paused: false, closed: false,
    getStats: async () => { reads++; return [{rid: 'r0', score: 5, packetsLost: 12, packetCount: 100, fractionLost: 64}]; },
  });
  watchLoss(producer, 'camera', log, () => at);
  producer.emit('score', [{score: 0}, {score: 10}]);
  producer.emit('score', [{score: 0}, {score: 0}]);
  assert.equal(reads, 0);
  producer.emit('score', [{score: 5}]);
  producer.emit('score', [{score: 4}]);
  await turn();
  assert.equal(reads, 1);
  assert.deepEqual(rows, [['media_loss', {source: 'camera', rid: 'r0', score: 5, loss_percent: 25, packets_lost: 12, packets_received: 100}]]);
  at = 30_000;
  producer.emit('score', [{score: 4}]);
  await turn();
  assert.equal(reads, 2);
});

test('close causes separate gateway kicks from client closes and drop unknown client text', () => {
  const kicked = new EventEmitter(), left = new EventEmitter();
  const causes = new CloseCauses<EventEmitter>();
  causes.record(kicked, 'slow_consumer_buffer');
  causes.record(kicked, 'ping_timeout');
  assert.deepEqual(causes.describe(kicked, 1006, ''), {code: 1006, closed_by: 'gateway', cause: 'slow_consumer_buffer'});
  assert.deepEqual(causes.describe(left, 1006, ''), {code: 1006, closed_by: 'lost'});
  assert.deepEqual(causes.describe(left, 4008, 'leave'), {code: 4008, closed_by: 'client', cause: 'leave'});
  assert.deepEqual(causes.describe(left, 4008, 'secret'), {code: 4008, closed_by: 'client', cause: undefined});
});

test('muted, closed and silent streams do not count as losing packets', () => {
  const stream = (scores: number[], state = {}) => ({paused: false, closed: false, score: scores.map(score => ({score})), ...state});
  assert.deepEqual(publicationQuality([
    stream([10]),
    stream([2, 9]),
    stream([3, 6]),
    stream([0]),
    stream([]),
    stream([3], {paused: true}),
    stream([3], {closed: true}),
  ]), {active: 3, degraded: 1});
});

test('a screen view reports its picture requests once, when it ends', () => {
  const {rows, log} = recorder();
  let at = 0;
  const view = Object.assign(new EventEmitter(), {
    observer: new EventEmitter(), rtpParameters: {codecs: [{mimeType: 'video/AV1'}]},
    enableTraceEvent: async () => {},
  });
  const ask = (time: number) => {
    at = time;
    const trace = {type: 'pli'};
    view.emit('trace', trace);
    view.emit('trace', trace);
  };
  watchScreenView(view, log, () => at);
  ask(100);
  ask(10_000);
  for (const time of [20_000, 20_200, 20_400, 22_400]) ask(time);
  assert.deepEqual(rows, []);
  at = 60_000;
  view.observer.emit('close');
  assert.deepEqual(rows, [['screen_view_end', {codec: 'video/AV1', view_ms: 60_000, picture_requests: 6, stuck_ms: 2400}]]);
});
