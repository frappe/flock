import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MediaHealth, type ProducerEvidence} from '../packages/core/src/media-health.js';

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
  let nativeSenderReads = 0;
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
  const primary = {
    id: 'primary-transport',
    getStats: async () => report({type: 'inbound-rtp', ssrc: 43, framesDecoded: 80}, {type: 'inbound-rtp', ssrc: 42, framesDecoded: 4}),
  };
  const evidence = () => ({
    connection: 'local',
    producers: [
      ...[...publications.values()].map((p): ProducerEvidence => ({
        id: p.id, connection: 'local', kind: 'video',
        stats: sampleIngress ? [{type: 'inbound-rtp', packetsReceived: 100}] : [],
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
  const health = new MediaHealth({
    isCurrent: candidate => candidate === generation,
    isJoined: () => true,
    hidden: () => hidden,
    evidence: () => readEvidence(),
    publications: () => publications,
    consumers: () => consumers,
    receiveTransports: () => [primary, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => captureActive,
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
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => {},
    record: (id, action) => actions.push([id, action]),
    exhausted: () => {errors.push(Object.assign(Error('Media recovery exhausted'), {code: 'media_recovery_exhausted'}));},
  });
  return {
    health, publications, consumers, actions, errors, wire, delayedStats, evidence,
    startSender: () => publications.set('camera', sender()),
    startReceiver: (id?: string) => {paused = false; consumers.set('remote-publication', receiver(id)); health.noteSubscription('remote-publication');},
    waitForRecreation: (wait: typeof waitForRecreation) => {waitForRecreation = wait;},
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
  let ingressPackets = 100;
  let sourceActiveCalls = 0;
  const publications = new Map<string, {id: string; track: object; getStats: () => Promise<RTCStatsReport>}>();
  const producer = {
    id: 'sender-1',
    track: {},
    getStats: async () => report({type: 'outbound-rtp', packetsSent: ingressPackets}),
  };
  publications.set('camera', producer);
  const health = new MediaHealth({
    isCurrent: () => true,
    isJoined: () => true,
    hidden: () => false,
    evidence: async () => ({
      connection: 'local',
      producers: [{id: producer.id, connection: 'local', kind: 'video', stats: [{type: 'inbound-rtp', packetsReceived: ingressPackets}]}],
      consumers: [],
    }),
    publications: () => publications,
    consumers: () => new Map(),
    receiveTransports: () => [undefined, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => {
      sourceActiveCalls++;
      return false;
    },
    policyPaused: () => false,
    tombstoned: () => false,
    subscribe: () => {},
    closeConsumer: async () => {},
    repairSender: async () => undefined,
    repairReceiver: async () => undefined,
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => {},
    record: () => {},
    exhausted: () => {},
  });

  for (let i = 0; i < 4; i++) {
    ingressPackets += 1;
    await health.sample(1);
    assert.equal(health.snapshot()[0].state, 'unknown');
    assert.equal(health.snapshot()[0].expectedActivity, 'unknown');
  }
  assert.equal(sourceActiveCalls, 4);
});

test('hiding the document mid-evidence resets baselines before parking on onVisible', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let hidden = false;
  let visibleListener: (() => void) | undefined;
  let gate: ReturnType<typeof pending<void>> | undefined;
  const repairs: string[] = [];
  const publications = new Map<string, {id: string; track: object; getStats: () => Promise<RTCStatsReport>}>();
  publications.set('camera', {
    id: 'sender-1',
    track: {},
    getStats: async () => report({type: 'outbound-rtp', packetsSent: 100}),
  });
  const health = new MediaHealth({
    isCurrent: () => true,
    isJoined: () => true,
    hidden: () => hidden,
    onVisible: resume => {
      visibleListener = resume;
      return () => {
        if (visibleListener === resume) visibleListener = undefined;
      };
    },
    evidence: async () => {
      if (gate) await gate.promise;
      return {
        connection: 'local',
        producers: [{id: 'sender-1', connection: 'local', kind: 'video', stats: [{type: 'inbound-rtp', packetsReceived: 100}]}],
        consumers: [],
      };
    },
    publications: () => publications,
    consumers: () => new Map(),
    receiveTransports: () => [undefined, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => true,
    policyPaused: () => false,
    tombstoned: () => false,
    subscribe: () => {},
    closeConsumer: async () => {},
    repairSender: async action => {
      repairs.push(action);
      return undefined;
    },
    repairReceiver: async () => undefined,
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => {},
    record: () => {},
    exhausted: () => {},
  });

  health.start(1);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(500);
    await yieldTurn();
  }
  assert.deepEqual(repairs, []);
  assert.equal(health.snapshot()[0].state, 'degraded');

  gate = pending<void>();
  t.mock.timers.tick(500);
  await yieldTurn();
  hidden = true;
  gate.resolve();
  gate = undefined;
  await yieldTurn();

  assert.equal(health.snapshot()[0].state, 'unknown');
  assert.equal(health.snapshot()[0].packets, undefined);
  assert.ok(visibleListener);
  assert.deepEqual(repairs, []);

  hidden = false;
  visibleListener!();
  await yieldTurn();
  assert.deepEqual(repairs, []);
  health.reset();
});

test('hiding the document during receiver stats await suppresses receiver repair and resets baselines', async () => {
  let hidden = false;
  let ingressPackets = 0;
  let statsGate: ReturnType<typeof pending<void>> | undefined;
  const repairs: string[] = [];
  const consumers = new Map<string, {
    id: string;
    kind: string;
    track: {id: string; muted: boolean};
    rtpParameters: {encodings: {ssrc: number}[]};
    getStats: () => Promise<RTCStatsReport>;
  }>();
  consumers.set('remote-video', {
    id: 'consumer-1',
    kind: 'video',
    track: {id: 'track-1', muted: false},
    rtpParameters: {encodings: [{ssrc: 77}]},
    getStats: async () => report({type: 'inbound-rtp', ssrc: 77, framesDecoded: 4}),
  });
  const recvTransport = {
    id: 'recv-1',
    getStats: async () => {
      if (statsGate) await statsGate.promise;
      return report({type: 'inbound-rtp', ssrc: 77, framesDecoded: 4});
    },
  };
  const health = new MediaHealth({
    isCurrent: () => true,
    isJoined: () => true,
    hidden: () => hidden,
    evidence: async () => ({
      connection: 'local',
      producers: [{
        id: 'remote-video',
        connection: 'remote',
        kind: 'video',
        expected: true,
        paused: false,
        stats: [{type: 'inbound-rtp', packetsReceived: ingressPackets += 10}],
      }],
      consumers: [{id: 'consumer-1', paused: false}],
    }),
    publications: () => new Map(),
    consumers: () => consumers,
    receiveTransports: () => [recvTransport, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => true,
    policyPaused: () => false,
    tombstoned: () => false,
    subscribe: () => {},
    closeConsumer: async () => {},
    repairSender: async () => undefined,
    repairReceiver: async action => {
      repairs.push(action);
      return undefined;
    },
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => {},
    record: () => {},
    exhausted: () => {},
  });
  health.noteSubscription('remote-video');

  for (let i = 0; i < 6; i++) await health.sample(1);
  assert.deepEqual(repairs, []);
  assert.equal(health.snapshot()[0].state, 'degraded');

  statsGate = pending<void>();
  const seventh = health.sample(1);
  await yieldTurn();
  hidden = true;
  statsGate.resolve();
  statsGate = undefined;
  await seventh;

  assert.deepEqual(repairs, []);
  assert.equal(health.snapshot()[0].state, 'unknown');
  assert.equal(health.snapshot()[0].packets, undefined);
});

test('MediaHealth.start pauses polling while hidden and resumes immediately when onVisible fires', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  let hidden = false;
  let samples = 0;
  let updates = 0;
  let visibleListener: (() => void) | undefined;
  let visibleRegistrations = 0;
  let visibleCleanups = 0;
  const publications = new Map<string, {id: string; track: object; getStats: () => Promise<RTCStatsReport>}>();
  publications.set('camera', {
    id: 'sender-1',
    track: {},
    getStats: async () => report({type: 'outbound-rtp', packetsSent: 10}),
  });
  const health = new MediaHealth({
    isCurrent: () => true,
    isJoined: () => true,
    hidden: () => hidden,
    onVisible: resume => {
      visibleRegistrations++;
      visibleListener = resume;
      return () => {
        visibleCleanups++;
        if (visibleListener === resume) visibleListener = undefined;
      };
    },
    evidence: async () => {
      samples++;
      return {
        connection: 'local',
        producers: [{id: 'sender-1', connection: 'local', kind: 'video', stats: [{type: 'inbound-rtp', packetsReceived: samples * 10}]}],
        consumers: [],
      };
    },
    publications: () => publications,
    consumers: () => new Map(),
    receiveTransports: () => [undefined, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => true,
    policyPaused: () => false,
    tombstoned: () => false,
    subscribe: () => {},
    closeConsumer: async () => {},
    repairSender: async () => undefined,
    repairReceiver: async () => undefined,
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => { updates++; },
    record: () => {},
    exhausted: () => {},
  });

  health.start(1);
  t.mock.timers.tick(500);
  await yieldTurn();
  assert.equal(samples, 1);
  assert.equal(updates, 1);

  hidden = true;
  t.mock.timers.tick(500);
  await yieldTurn();
  assert.equal(samples, 1);
  assert.equal(updates, 2);
  assert.equal(health.snapshot()[0].state, 'unknown');
  assert.equal(visibleRegistrations, 1);
  assert.ok(visibleListener);

  t.mock.timers.tick(5000);
  await yieldTurn();
  assert.equal(samples, 1);
  assert.equal(updates, 2);

  hidden = false;
  visibleListener!();
  await yieldTurn();
  assert.equal(visibleCleanups, 1);
  assert.equal(samples, 2);
  assert.equal(updates, 3);

  t.mock.timers.tick(500);
  await yieldTurn();
  assert.equal(samples, 3);
  assert.equal(updates, 4);

  health.reset();
});
