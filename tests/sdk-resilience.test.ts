import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import type {Device} from 'mediasoup-client';
import {TransportLifecycle} from '../packages/core/src/transport-lifecycle.js';
import {MediaHealth} from '../packages/core/src/media-health.js';

class ScriptedTransport extends EventEmitter {
  readonly observer = new EventEmitter();
  closed = false;
  constructor(readonly id: string, readonly direction: 'send' | 'recv') { super(); }
  close() { this.closed = true; this.observer.emit('close'); }
}

test('TransportLifecycle.replace enforces per-slot token bucket and exponential cooldown', async () => {
  let nextId = 0;
  let failClose = true;
  let clock = 1_000_000;
  const device = {
    handlerName: 'Chrome111',
    rtpCapabilities: {codecs: []},
    load: async () => {},
    createSendTransport: (opts: {id: string}) => new ScriptedTransport(opts.id, 'send'),
    createRecvTransport: (opts: {id: string}) => new ScriptedTransport(opts.id, 'recv'),
  } as unknown as Device;
  const lifecycle = new TransportLifecycle({
    createDevice: async () => device,
    isCurrent: () => true,
    obsoleteSetup: () => new Error('obsolete'),
    recordPhase: () => {},
    now: () => clock,
    request: async method => {
      if (method === 'closeTransport' && failClose) throw new Error('already_closed');
      if (method === 'createTransport') return {id: 't-' + (++nextId)};
    },
  });
  await lifecycle.prepare({rtpCapabilities: {codecs: []}}, new Set(['subscribe']), {iceServers: []}, 1);
  assert.equal(lifecycle.receive('video')?.id, 't-1');
  const replaced = await lifecycle.replace('recv', 1, () => {});
  assert.equal(replaced?.id, 't-2');
  assert.equal(await lifecycle.replace('recv', 1, () => assert.fail('must stay bounded')), undefined);
  clock += 15_000;
  lifecycle.markHealthy('recv');
  assert.equal(await lifecycle.replace('recv', 1, () => assert.fail('cooldown active')), undefined);
  clock += 20_000;
  lifecycle.markHealthy('recv');
  failClose = false;
  assert.equal((await lifecycle.replace('recv', 1, () => {}))?.id, 't-3');
  clock += 35_000;
  lifecycle.markHealthy('recv');
  assert.equal(await lifecycle.replace('recv', 1, () => assert.fail('60s cooldown active')), undefined);
  clock += 30_000;
  lifecycle.markHealthy('recv');
  assert.equal((await lifecycle.replace('recv', 1, () => {}))?.id, 't-4');
  clock += 130_000;
  lifecycle.markHealthy('recv');
  assert.equal(await lifecycle.replace('recv', 1, () => assert.fail('window budget exhausted')), undefined);
  clock += 10 * 60_000;
  lifecycle.markHealthy('recv');
  assert.equal((await lifecycle.replace('recv', 1, () => {}))?.id, 't-5');
  assert.equal(await lifecycle.replace('send', 1, () => assert.fail('no send transport')), undefined);
  await lifecycle.expand({rtpCapabilities: {codecs: []}}, new Set(['publish_audio']), 1, async () => {});
  assert.ok(await lifecycle.replace('send', 1, () => {}));
  lifecycle.dispose();
});

test('TransportLifecycle refunds budget when allocate throws and unblocks by wall-clock cooldown when tab is hidden', async () => {
  let clock = 1_000_000;
  let allocated = 0;
  let failCreate = false;
  const makeTransport = () => ({
    id: `tx-${++allocated}`,
    direction: 'recv' as const,
    closed: false,
    close() { this.closed = true; },
    on() {},
    observer: {on() {}},
    restartIce: async () => {},
    getStats: async () => new Map() as unknown as RTCStatsReport,
  });
  const lifecycle = new TransportLifecycle({
    createDevice: async () => ({
      handlerName: 'Chrome111',
      load: async () => {},
      createSendTransport: () => makeTransport(),
      createRecvTransport: () => makeTransport(),
    } as any),
    request: async method => {
      if (method === 'createTransport') {
        if (failCreate) throw new Error('temporary_rpc_failure');
        return {id: `srv-${allocated + 1}`};
      }
      return {};
    },
    isCurrent: () => true,
    obsoleteSetup: () => new Error('obsolete'),
    recordPhase: () => {},
    now: () => clock,
  });
  await lifecycle.prepare({rtpCapabilities: {codecs: []}}, new Set(['subscribe']), {iceServers: []}, 1);
  assert.equal(allocated, 1);

  failCreate = true;
  await assert.rejects(() => lifecycle.replace('recv', 1, () => {}), /temporary_rpc_failure/);
  failCreate = false;
  const recovered = await lifecycle.replace('recv', 1, () => {});
  assert.ok(recovered, 'Slot must recover immediately after a refunded allocate() failure');
  assert.equal(allocated, 2);

  clock += 10_000;
  assert.equal(await lifecycle.replace('recv', 1, () => {}), undefined, 'Still inside 30 s cooldown');
  clock += 25_000;
  const unblocked = await lifecycle.replace('recv', 1, () => {});
  assert.ok(unblocked, 'Wall-clock cooldown expiry must unblock slot without markHealthy');
  assert.equal(allocated, 3);
  lifecycle.dispose();
});

test('MediaHealth ignores unknown/DTX-silent paths when determining slot health and uses injected clock', async () => {
  const healthySlots: string[] = [];
  const actions: string[] = [];
  let clock = 1_000_000;
  let ingress = 0;
  let frames = 10;
  const videoConsumer = {
    id: 'c-vid',
    kind: 'video',
    track: {id: 'track-v', muted: false},
    rtpParameters: {encodings: [{ssrc: 1001}]},
    getStats: async () => new Map([['r', {type: 'inbound-rtp', ssrc: 1001, framesDecoded: frames}]]) as unknown as RTCStatsReport,
  };
  const silentAudioConsumer = {
    id: 'c-aud',
    kind: 'audio',
    track: {id: 'track-a', muted: true},
    rtpParameters: {encodings: [{ssrc: 1002}]},
    getStats: async () => new Map() as unknown as RTCStatsReport,
  };
  const recvTransport = {
    getStats: async () => new Map([
      ['rv', {type: 'inbound-rtp', ssrc: 1001, framesDecoded: frames}],
    ]) as unknown as RTCStatsReport,
  };
  const health = new MediaHealth<'camera', any, typeof videoConsumer>({
    isCurrent: () => true,
    isJoined: () => true,
    hidden: () => false,
    now: () => clock,
    evidence: async () => ({
      connection: 'me',
      producers: [
        {id: 'p-1', connection: 'other', kind: 'video', expected: true, stats: [{type: 'inbound-rtp', packetsReceived: ingress}]},
        {id: 'p-2', connection: 'other2', kind: 'audio', expected: true, paused: true, stats: [{type: 'inbound-rtp', packetsReceived: 0}]},
      ],
      consumers: [{id: 'c-vid', paused: false}, {id: 'c-aud', paused: false}],
    }),
    publications: () => new Map(),
    consumers: () => new Map([['p-1', videoConsumer], ['p-2', silentAudioConsumer]]),
    receiveTransports: () => [recvTransport, undefined],
    receiveSlot: () => 'recv',
    sourceActive: () => true,
    policyPaused: () => false,
    tombstoned: () => false,
    subscribe: () => {},
    closeConsumer: async () => {},
    repairSender: async () => undefined,
    repairReceiver: async action => { actions.push(action); return undefined; },
    onSlotHealthy: slot => healthySlots.push(slot),
    healthyResetMs: 30_000,
    finishSample: () => {},
    measure: (_id, _phase, work) => work(),
    observeStats: () => {},
    onUpdate: () => {},
    record: () => {},
    exhausted: () => {},
  });

  ingress = 100; frames = 10; await health.sample(1);
  ingress = 120; frames = 20; await health.sample(1);
  healthySlots.length = 0;
  for (let i = 0; i < 6; i++) {
    ingress += 20;
    clock += 1000;
    await health.sample(1);
  }
  assert.deepEqual(actions, ['request_keyframe']);
  assert.equal(health.snapshot().find(p => p.id === 'c-vid')?.attempts, 1);
  assert.ok(!healthySlots.includes('recv'), 'degraded active path must NOT signal slot healthy');

  for (let i = 0; i < 3; i++) {
    ingress += 20; frames += 10;
    clock += 1000;
    await health.sample(1);
  }
  assert.equal(health.snapshot().find(p => p.id === 'c-vid')?.state, 'healthy');
  assert.equal(health.snapshot().find(p => p.id === 'c-vid')?.attempts, 1);
  assert.ok(!healthySlots.includes('recv'), 'slot must wait for healthyResetMs before signalling healthy');
  ingress += 20; frames += 10;
  clock += 30_000;
  await health.sample(1);
  assert.equal(health.snapshot().find(p => p.id === 'c-vid')?.state, 'healthy');
  assert.equal(health.snapshot().find(p => p.id === 'c-vid')?.attempts, 0);
  assert.equal(health.snapshot().find(p => p.id === 'c-aud')?.state, 'unknown');
  assert.ok(healthySlots.includes('recv'), 'silent/unknown path must not block healthy active path from unblocking slot');
});

test('TransportLifecycle retries produce across default >1000 ms spool restart window and fails after deadline', async () => {
  let clock = 1000;
  let produceAttempts = 0;
  let produceHandler: any;
  const makeTransport = () => ({
    id: 'tx-send-1',
    direction: 'send' as const,
    closed: false,
    close() { this.closed = true; },
    on(event: string, fn: any) { if (event === 'produce') produceHandler = fn; },
    observer: {on() {}},
    restartIce: async () => {},
    getStats: async () => new Map() as unknown as RTCStatsReport,
  });
  let recoverAt = 2400;
  const lifecycle = new TransportLifecycle({
    now: () => clock,
    sleep: async ms => { clock += ms; },
    createDevice: async () => ({
      handlerName: 'Chrome111',
      load: async () => {},
      createSendTransport: () => makeTransport(),
      createRecvTransport: () => makeTransport(),
    } as any),
    request: async method => {
      if (method === 'createTransport') return {id: 'tx-send-1'};
      if (method === 'produce') {
        produceAttempts++;
        if (clock < recoverAt) throw Object.assign(new Error('spool restarting'), {code: 'metering_unavailable'});
        return {id: 'prod-ok-1'};
      }
      return {};
    },
    isCurrent: () => true,
    obsoleteSetup: () => new Error('obsolete'),
    recordPhase: () => {},
  });
  await lifecycle.prepare({rtpCapabilities: {codecs: []}}, new Set(['publish_video']), {iceServers: []}, 1);
  assert.ok(produceHandler);
  const reply = await new Promise<any>((resolve, reject) => {
    produceHandler({kind: 'video', rtpParameters: {}, appData: {source: 'camera'}}, resolve, reject);
  });
  assert.equal(reply.id, 'prod-ok-1');
  assert.ok(produceAttempts >= 3, `expected >= 3 attempts across 1400 ms outage, got ${produceAttempts}`);
  assert.ok(clock >= recoverAt && clock - 1000 <= 3500, `expected recovery inside 3500 ms budget, elapsed=${clock - 1000}`);

  const start2 = clock;
  recoverAt = start2 + 10_000;
  await assert.rejects(
    () => new Promise<any>((resolve, reject) => {
      produceHandler({kind: 'video', rtpParameters: {}, appData: {source: 'camera'}}, resolve, reject);
    }),
    (err: any) => err?.code === 'metering_unavailable',
  );
  assert.ok(clock - start2 >= 3000 && clock - start2 <= 3600, `expected bounded deadline exhaustion, elapsed=${clock - start2}`);
  lifecycle.dispose();
});

test('MediaHealth video ingress boundary: <=2 pkt/500ms stays unknown (zero repairs), 3 pkt/500ms triggers recovery', async () => {
  const runWithDelta = async (delta: number) => {
    let clock = 10_000;
    let ingress = 10;
    const actions: string[] = [];
    const videoConsumer = {
      id: `c-delta-${delta}`,
      kind: 'video',
      track: {id: `t-delta-${delta}`, muted: true},
      rtpParameters: {encodings: [{ssrc: 5000 + delta}]},
      getStats: async () => new Map() as unknown as RTCStatsReport,
    };
    const recvTransport = {
      id: `recv-delta-${delta}`,
      getStats: async () => new Map() as unknown as RTCStatsReport,
    };
    const health = new MediaHealth<'camera', any, typeof videoConsumer>({
      now: () => clock,
      isCurrent: () => true,
      isJoined: () => true,
      hidden: () => false,
      consumers: () => new Map([['p-v', videoConsumer]]),
      publications: () => new Map(),
      evidence: async () => ({
        connection: 'me',
        producers: [
          {id: 'p-v', connection: 'other', kind: 'video', expected: true, stats: [{type: 'inbound-rtp', packetsReceived: ingress}]},
        ],
        consumers: [{id: videoConsumer.id, paused: false}],
      }),
      receiveTransports: () => [recvTransport, undefined],
      receiveSlot: () => 'recv',
      policyPaused: () => false,
      tombstoned: () => false,
      sourceActive: () => false,
      subscribe: () => {},
      closeConsumer: async () => {},
      repairSender: async () => undefined,
      repairReceiver: async action => { actions.push(action); return undefined; },
      observeStats: () => {},
      measure: async (_id, _phase, work) => work(),
      record: () => {},
      exhausted: () => {},
      onUpdate: () => {},
      finishSample: () => {},
    });
    for (let i = 0; i < 16; i++) {
      ingress += delta;
      clock += 500;
      await health.sample(1);
    }
    return {actions, snapshot: health.snapshot()};
  };

  for (const staticDelta of [0, 1, 2]) {
    const res = await runWithDelta(staticDelta);
    assert.deepEqual(res.actions, [], `Static video at ${staticDelta} pkt/tick must not trigger repairs`);
    assert.equal(res.snapshot[0]?.expectedActivity, 'unknown', `Expected unknown activity at ${staticDelta} pkt/tick`);
  }
  const activeRes = await runWithDelta(3);
  assert.ok(activeRes.actions.includes('request_keyframe'), `Expected request_keyframe at 3 pkt/tick, got ${JSON.stringify(activeRes.actions)}`);
});
