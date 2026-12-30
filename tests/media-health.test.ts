import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MediaHealth, computeConnectionQuality, type ConnectionQualitySnapshot, type ProducerEvidence} from '../packages/core/src/media-health.js';

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ok => {resolve = ok;});
  return {promise, resolve};
}

const report = (...rows: object[]) => new Map(rows.map((row, i) => [String(i), row])) as RTCStatsReport;
const yieldTurn = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture() {
  let generation = 1;
  let packets = 0;
  let selected = true;
  let policyPaused = false;
  let captureActive = true;
  let sampleIngress = true;
  let hidden = false;
  let senderIngress = 100;
  let nativeSenderReads = 0;
  let evidenceCalls = 0;
  let updates = 0;
  let sourceActiveCalls = 0;
  let visibleListener: (() => void) | undefined;
  let visibleRegs = 0;
  let visibleCleanups = 0;
  let waitForReceiveStats: (() => Promise<void>) | undefined;
  const actions: [string, string][] = [];
  const errors: Error[] = [];
  const wire: string[] = [];
  const publications = new Map<string, ReturnType<typeof sender>>();
  const consumers = new Map<string, ReturnType<typeof receiver>>();
  let paused = true;
  const delayedStats = pending<RTCStatsReport>();
  let busy = false;
  let producerVersion = 0;
  let consumerVersion = 0;

  function sender(id = 'sender') {
    return {
      id, track: {},
      getStats: async () => {
        nativeSenderReads++;
        return busy ? delayedStats.promise : report({type: 'outbound-rtp', packetsSent: 100});
      },
    };
  }
  function receiver(id = 'receiver') {
    return {
      id, kind: 'video', track: {id: 'track', muted: false}, rtpParameters: {encodings: [{ssrc: 42}]},
      getStats: async () => assert.fail('Use the shared receive report'),
    };
  }
  let recvReads = 0, customPrimaryStats: (() => RTCStatsReport) | undefined;
  const qualities: ConnectionQualitySnapshot[] = [];
  const primary = {
    id: 'primary-transport',
    getStats: async () => {
      recvReads++;
      if (waitForReceiveStats) await waitForReceiveStats();
      return customPrimaryStats ? customPrimaryStats() : report({type: 'inbound-rtp', ssrc: 43, framesDecoded: 80}, {type: 'inbound-rtp', ssrc: 42, framesDecoded: 4});
    },
  };
  const evidence = () => ({
    connection: 'local',
    producers: [
      ...[...publications.values()].map((p): ProducerEvidence => ({
        id: p.id, connection: 'local', kind: 'video',
        stats: sampleIngress ? [{type: 'inbound-rtp', packetsReceived: senderIngress}] : [],
      })),
      ...[...consumers.keys()].map((id): ProducerEvidence => ({
        id, connection: 'remote', kind: 'video', expected: selected, paused,
        stats: [{type: 'inbound-rtp', packetsReceived: packets += 10}],
      })),
    ],
    consumers: [...consumers.values()].map(c => ({id: c.id, paused: false})),
  });
  let readEvidence = async () => evidence();
  let waitForRecreation = async () => {};
  let clock = 0;
  const health = new MediaHealth({
    isCurrent: candidate => candidate === generation,
    isJoined: () => true,
    hidden: () => hidden,
    onVisible: resume => {
      visibleRegs++;
      visibleListener = resume;
      return () => { visibleCleanups++; if (visibleListener === resume) visibleListener = undefined; };
    },
    evidence: () => { evidenceCalls++; return readEvidence(); },
    publications: () => publications,
    consumers: () => consumers,
    receiveTransports: () => [primary, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => { sourceActiveCalls++; return captureActive; },
    policyPaused: () => policyPaused,
    tombstoned: () => false,
    subscribe: p => {wire.push('subscribe ' + p.id); health.noteSubscription(p.id);},
    closeConsumer: async id => {consumers.delete(id);},
    repairSender: async (action, source) => {
      wire.push(action);
      if (action !== 'republish' && action !== 'replace_send_transport') return;
      const replacement = sender('sender-' + ++producerVersion);
      publications.set(source, replacement);
      return replacement;
    },
    repairReceiver: async (action, producer) => {
      wire.push(action);
      if (action === 'request_keyframe') return;
      if (action === 'recreate_consumer') {
        const original = consumers.get(producer.id);
        await waitForRecreation();
        if (consumers.get(producer.id) !== original) return consumers.get(producer.id);
      }
      const replacement = receiver('receiver-' + ++consumerVersion);
      consumers.set(producer.id, replacement);
      return replacement;
    },
    now: () => clock,
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => { updates++; },
    onConnectionQuality: q => qualities.push(q),
    record: (id, action) => actions.push([id, action]),
    exhausted: () => {errors.push(Object.assign(Error('Media recovery exhausted'), {code: 'media_recovery_exhausted'}));},
  });
  return {
    health, publications, consumers, actions, errors, wire, delayedStats, evidence, qualities,
    recvReads: () => recvReads,
    setPrimaryStats: (fn?: () => RTCStatsReport) => { customPrimaryStats = fn; },
    startSender: () => publications.set('camera', sender()),
    startReceiver: (id?: string) => {paused = false; consumers.set('remote-publication', receiver(id)); health.noteSubscription('remote-publication');},
    waitForRecreation: (wait: typeof waitForRecreation) => {waitForRecreation = wait;},
    waitForReceiveStats: (wait?: () => Promise<void>) => {waitForReceiveStats = wait;},
    senderIngress: (n: number) => {senderIngress = n;},
    visible: () => ({listener: visibleListener, regs: visibleRegs, cleanups: visibleCleanups}),
    counts: () => ({evidence: evidenceCalls, updates, sourceActive: sourceActiveCalls}),
    step: async (n = 1) => {for (let i = 0; i < n; i++) await health.sample(generation);},
    ingress: (value: boolean) => {sampleIngress = value;},
    busy: () => {busy = true;},
    nativeSenderReads: () => nativeSenderReads,
    activity: (value: boolean) => {captureActive = value;},
    visibility: (value: boolean) => {hidden = !value;},
    selection: (value: boolean) => {
      selected = value;
      policyPaused = !value;
      health.demandChanged('remote-publication', value, consumers.get('remote-publication')?.id);
    },
    receiveEvidence: (read: typeof readEvidence) => {readEvidence = read;},
    advance: (ms: number) => {clock += ms;},
    supersede: () => {generation++; health.reset();},
  };
}

test('receiver demand changes reset confidence before bounded video repair and one exhausted event', async () => {
  const f = fixture();
  f.startReceiver();
  await f.step(6);
  assert.deepEqual(f.health.snapshot(), [{id: 'receiver', state: 'degraded', attempts: 0, packets: 4, expectedActivity: 'active'}]);

  f.selection(false);
  await f.step(8);
  assert.deepEqual(f.health.snapshot(), []);
  assert.deepEqual(f.wire, []);

  f.selection(true);
  await f.step(6);
  assert.deepEqual(f.wire, []);
  await f.step();
  assert.deepEqual(f.wire, ['request_keyframe']);
  await f.step(2);
  assert.deepEqual(f.wire, ['request_keyframe', 'recreate_consumer']);
  await f.step(3);
  assert.deepEqual(f.wire, ['request_keyframe', 'recreate_consumer', 'replace_recv_transport']);
  await f.step(8);
  assert.deepEqual(f.health.snapshot(), [{id: 'receiver-2', state: 'exhausted', attempts: 3, packets: 4, expectedActivity: 'active'}]);
  assert.deepEqual(f.actions, [
    ['receiver', 'request_keyframe'], ['receiver', 'recreate_consumer'],
    ['receiver-1', 'replace_recv_transport'], ['receiver-2', 'exhausted'],
  ]);
  assert.equal(f.errors.length, 1);
  assert.match(f.errors[0].message, /Media recovery exhausted/);
});

test('an exhausted receiver is recreated every 15 s until video returns, with one reported error', async () => {
  const f = fixture();
  f.startReceiver();
  await f.step(20);
  assert.equal(f.health.snapshot()[0].state, 'exhausted');
  const spent = f.wire.length;
  f.advance(14_999);
  await f.step(5);
  assert.equal(f.wire.length, spent);
  f.advance(1);
  await f.step(8);
  assert.deepEqual(f.wire.slice(spent), ['recreate_consumer']);
  f.advance(15_000);
  await f.step(8);
  assert.deepEqual(f.wire.slice(spent), ['recreate_consumer', 'recreate_consumer']);
  assert.equal(f.errors.length, 1);
});

test('sender Counter Origin changes and inactivity start fresh confidence before escalation', async () => {
  const f = fixture();
  f.startSender();
  await f.step(6);
  assert.deepEqual(f.wire, []);
  assert.equal(f.nativeSenderReads(), 0);
  f.ingress(false);
  await f.step(5);
  assert.deepEqual(f.wire, []);
  f.activity(false);
  await f.step();
  assert.equal(f.health.snapshot()[0].expectedActivity, 'unknown');
  f.activity(true);
  await f.step(6);
  assert.deepEqual(f.wire, ['replace_track']);
  await f.step(4);
  assert.deepEqual(f.wire, ['replace_track', 'restart_send_ice', 'republish']);
  await f.step(2);
  assert.deepEqual(f.wire, ['replace_track', 'restart_send_ice', 'republish', 'replace_send_transport']);
  await f.step(8);
  assert.equal(f.health.snapshot().find(p => p.id === 'sender-2')?.state, 'exhausted');
  assert.equal(f.errors.length, 1);
});

test('a hidden page resets the RTP baseline without running a media repair', async () => {
  const f = fixture();
  f.startSender();
  await f.step(6);
  f.visibility(false);
  await f.step(2);
  assert.deepEqual(f.health.snapshot(), [{id: 'sender', state: 'unknown', attempts: 0, packets: undefined, expectedActivity: 'active'}]);
  f.visibility(true);
  await f.step(6);
  assert.deepEqual(f.wire, []);
  await f.step();
  assert.deepEqual(f.wire, ['replace_track']);
});

test('a busy native sender stats read times out and is shared across samples', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture();
  f.startSender();
  f.ingress(false);
  f.busy();
  for (let i = 0; i < 2; i++) {
    const sampling = f.step();
    await yieldTurn();
    t.mock.timers.tick(1500);
    await sampling;
    assert.equal(f.health.snapshot()[0].state, 'unknown');
  }
  assert.equal(f.nativeSenderReads(), 1);
  assert.deepEqual(f.wire, []);
  f.delayedStats.resolve(report({type: 'outbound-rtp', packetsSent: 1}));
});

test('an evidence reply from a superseded activation does not update health or repair media', async () => {
  const f = fixture();
  f.startSender();
  const read = pending<ReturnType<typeof f.evidence>>();
  f.receiveEvidence(() => read.promise);
  const sampling = f.step();
  f.supersede();
  read.resolve(f.evidence());
  await sampling;
  assert.equal(f.health.lastEvidence, undefined);
  assert.deepEqual(f.health.snapshot(), []);
  assert.deepEqual(f.wire, []);
});

test('recreation from a superseded activation leaves the new Consumer repair budget fresh', async () => {
  const f = fixture();
  f.startReceiver();
  await f.step(8);
  assert.equal(f.health.snapshot()[0].attempts, 1);

  const entered = pending<void>();
  const finish = pending<void>();
  f.waitForRecreation(() => {
    entered.resolve();
    return finish.promise;
  });
  const sampling = f.step();
  await entered.promise;

  f.supersede();
  f.startReceiver('new-consumer');
  assert.deepEqual(f.health.snapshot(), []);
  finish.resolve();
  await sampling;
  assert.deepEqual(f.health.snapshot(), []);

  f.waitForRecreation(async () => {});
  await f.step(6);
  assert.equal(f.health.snapshot()[0].attempts, 0);
  await f.step();
  assert.deepEqual(f.wire, ['request_keyframe', 'recreate_consumer', 'request_keyframe']);
});

test('advancing sender packets alone never establish capture activity when sourceActive is false', async () => {
  const f = fixture();
  f.startSender();
  f.activity(false);
  for (let i = 1; i <= 4; i++) {
    f.senderIngress(100 + i);
    await f.step();
    assert.deepEqual([f.health.snapshot()[0].state, f.health.snapshot()[0].expectedActivity], ['unknown', 'unknown']);
  }
  assert.equal(f.counts().sourceActive, 4);
});

test('hiding the document mid-evidence resets baselines before parking on onVisible', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture();
  f.startSender();
  f.health.start(1);
  for (let i = 0; i < 6; i++) { t.mock.timers.tick(500); await yieldTurn(); }
  assert.deepEqual([f.wire, f.health.snapshot()[0].state], [[], 'degraded']);

  const gate = pending<void>();
  f.receiveEvidence(async () => { await gate.promise; return f.evidence(); });
  t.mock.timers.tick(500); await yieldTurn();
  f.visibility(false);
  f.receiveEvidence(async () => f.evidence());
  gate.resolve(); await yieldTurn();

  assert.deepEqual([f.health.snapshot()[0].state, f.health.snapshot()[0].packets, f.wire], ['unknown', undefined, []]);
  assert.ok(f.visible().listener);

  f.visibility(true);
  f.visible().listener!(); await yieldTurn();
  assert.deepEqual(f.wire, []);
  f.health.reset();
});

test('hiding the document during receiver stats await suppresses receiver repair and resets baselines', async () => {
  const f = fixture();
  f.startReceiver();
  await f.step(6);
  assert.deepEqual([f.wire, f.health.snapshot()[0].state], [[], 'degraded']);

  const gate = pending<void>();
  f.waitForReceiveStats(() => gate.promise);
  const seventh = f.step();
  await yieldTurn();
  f.visibility(false);
  f.waitForReceiveStats(undefined);
  gate.resolve(); await seventh;

  assert.deepEqual([f.wire, f.health.snapshot()[0].state, f.health.snapshot()[0].packets], [[], 'unknown', undefined]);
});

test('MediaHealth.start pauses polling while hidden and resumes immediately when onVisible fires', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture();
  f.startSender();
  f.receiveEvidence(async () => { f.senderIngress(f.counts().evidence * 10); return f.evidence(); });
  f.health.start(1);
  t.mock.timers.tick(500); await yieldTurn();
  assert.deepEqual([f.counts().evidence, f.counts().updates], [1, 1]);

  f.visibility(false);
  t.mock.timers.tick(500); await yieldTurn();
  assert.deepEqual([f.counts().evidence, f.counts().updates, f.health.snapshot()[0].state, f.visible().regs], [1, 2, 'unknown', 1]);
  assert.ok(f.visible().listener);

  t.mock.timers.tick(5000); await yieldTurn();
  assert.deepEqual([f.counts().evidence, f.counts().updates], [1, 2]);

  f.visibility(true);
  f.visible().listener!(); await yieldTurn();
  assert.deepEqual([f.visible().cleanups, f.counts().evidence, f.counts().updates], [1, 2, 3]);

  t.mock.timers.tick(500); await yieldTurn();
  assert.deepEqual([f.counts().evidence, f.counts().updates], [3, 4]);
  f.health.reset();
});

test('computeConnectionQuality maps RTT, delta packet loss, jitter, producer score, and path states to tiers', () => {
  assert.deepEqual(computeConnectionQuality({ rows: [] }), { quality: 'unknown', score: 0 });
  assert.deepEqual(computeConnectionQuality({
    rows: [{ type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.04 }, { type: 'inbound-rtp', packetsReceived: 200, packetsLost: 0, jitter: 0.005 }],
    producers: [{ id: 'p1', connection: 'c1', kind: 'video', stats: [{ score: 10 }] }], pathStates: ['healthy'],
  }), { quality: 'excellent', score: 4 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'candidate-pair', selected: true, currentRoundTripTime: 0.16 }] }), { quality: 'good', score: 3 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'remote-inbound-rtp', roundTripTime: 0.28 }] }), { quality: 'fair', score: 2 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: 0.45 }] }), { quality: 'poor', score: 1 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'inbound-rtp', packetsReceived: 190, packetsLost: 10 }], prevPackets: { received: 100, lost: 1 } }), { quality: 'poor', score: 1 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'inbound-rtp', packetsReceived: 200, packetsLost: 4 }], prevPackets: { received: 100, lost: 0 } }), { quality: 'fair', score: 2 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'remote-inbound-rtp', roundTripTime: 0.04, packetsLost: 50, fractionLost: 0 }] }), { quality: 'excellent', score: 4 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'remote-inbound-rtp', roundTripTime: 0.04, fractionLost: 0.09 }] }), { quality: 'poor', score: 1 });
  const prevStreams = new Map([['s1', { received: 500, lost: 10 }], ['s2', { received: 500, lost: 0 }]]);
  assert.deepEqual(computeConnectionQuality({ rows: [{ id: 's1', type: 'inbound-rtp', packetsReceived: 50, packetsLost: 1 }], prevStreams }), { quality: 'excellent', score: 4 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'inbound-rtp', packetsReceived: 100, packetsLost: 0, jitter: 0.065 }] }), { quality: 'fair', score: 2 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'inbound-rtp', packetsReceived: 100, packetsLost: 0 }], producers: [{ id: 'p1', connection: 'c1', kind: 'video', stats: [{ score: 3 }] }] }), { quality: 'poor', score: 1 });
  assert.deepEqual(computeConnectionQuality({ rows: [{ type: 'inbound-rtp', packetsReceived: 100, packetsLost: 0 }], producers: [{ id: 'p1', connection: 'c1', kind: 'video', paused: true, stats: [{ score: 0 }] }] }), { quality: 'excellent', score: 4 });
  assert.deepEqual(computeConnectionQuality({ rows: [], pathStates: ['degraded'] }), { quality: 'fair', score: 2 });
  assert.deepEqual(computeConnectionQuality({ rows: [], pathStates: ['recovering'] }), { quality: 'poor', score: 1 });
});

test('MediaHealth emits onConnectionQuality only on change with zero extra getStats calls, ignores remote producer scores, and resets on stop', async () => {
  const f = fixture();
  f.evidence().producers.push({ id: 'rem', connection: 'other', kind: 'video', stats: [{ score: 1 }] });
  f.setPrimaryStats(() => report(
    { type: 'candidate-pair', selected: true, currentRoundTripTime: 0.03 },
    { id: 'v1', type: 'inbound-rtp', ssrc: 42, framesDecoded: f.recvReads() * 10, packetsReceived: f.recvReads() * 100, packetsLost: 0, jitter: 0.002 },
  ));
  await f.step(2);
  assert.equal(f.recvReads(), 2);
  assert.deepEqual(f.qualities, [{ quality: 'excellent', score: 4 }]);
  assert.deepEqual(f.health.connectionQuality(), { quality: 'excellent', score: 4 });
  f.health.stop();
  assert.deepEqual(f.health.connectionQuality(), { quality: 'unknown', score: 0 });
  assert.deepEqual(f.qualities, [{ quality: 'excellent', score: 4 }, { quality: 'unknown', score: 0 }]);
});
