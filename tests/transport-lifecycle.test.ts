import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import type {Device} from 'mediasoup-client';
import {TransportLifecycle} from '../packages/core/src/transport-lifecycle.js';

const profile = {rtpCapabilities: {codecs: []}, separateReceiveKinds: true};
const ice = {iceServers: [{urls: 'turn:localhost'}]};
const actions = new Set(['publish_audio', 'subscribe']);

class ScriptedTransport extends EventEmitter {
  readonly observer = new EventEmitter();
  closed = false;

  constructor(readonly id: string, readonly direction: 'send' | 'recv') {
    super();
  }

  close() {
    this.closed = true;
    this.observer.emit('close');
  }
}

function fixture(handlerName: string, clock?: () => number) {
  let generation = 1;
  let nextId = 0;
  let nextAllocation: Promise<{id: string}> | undefined;
  let nextAllocationStart: (() => void) | undefined;
  const wire: [string, unknown][] = [];
  const native: ScriptedTransport[] = [];
  const phases: string[] = [];
  const create = (direction: 'send' | 'recv', options: {id: string}) => {
    const transport = new ScriptedTransport(options.id, direction);
    native.push(transport);
    return transport;
  };
  const device: Device = {
    handlerName,
    rtpCapabilities: profile.rtpCapabilities,
    load: async () => {},
    createSendTransport: (options: {id: string}) => create('send', options),
    createRecvTransport: (options: {id: string}) => create('recv', options),
  } as never;
  const lifecycle = new TransportLifecycle({
    createDevice: async () => device,
    isCurrent: candidate => candidate === generation,
    obsoleteSetup: () => new Error('Media setup superseded'),
    recordPhase: (_id, phase) => phases.push(phase),
    now: clock,
    request: async (method, data) => {
      wire.push([method, data]);
      if (method === 'createTransport') {
        const allocation = nextAllocation;
        const onStart = nextAllocationStart;
        nextAllocation = undefined;
        nextAllocationStart = undefined;
        if (allocation) {
          onStart?.();
          return allocation;
        }
        return {id: String(++nextId)};
      }
      if (method === 'produce') return {id: 'producer'};
    },
  });
  return {lifecycle, wire, native, phases,
    supersede: () => { generation++; lifecycle.dispose(); },
    holdAllocation: (allocation: Promise<{id: string}>, onStart?: () => void) => {
      nextAllocation = allocation;
      nextAllocationStart = onStart;
    },
  };
}

test('join creates untyped shared receive for other clients and wires signalling', async () => {
  const {lifecycle, native, wire, phases} = fixture('Chrome111');
  await lifecycle.prepare(profile, actions, ice, 1);
  assert.deepEqual(wire, [
    ['createTransport', {direction: 'send'}],
    ['createTransport', {direction: 'recv'}],
  ]);
  assert.equal(lifecycle.receive('audio'), lifecycle.receive('video'));
  const [send, recv] = native;
  const dtlsParameters = {role: 'auto'};
  const rtpParameters = {codecs: []};
  await new Promise<void>((resolve, reject) => recv.emit('connect', {dtlsParameters}, resolve, reject));
  const producer = await new Promise((resolve, reject) =>
    send.emit('produce', {kind: 'audio', rtpParameters, appData: {source: 'mic'}}, resolve, reject));
  assert.deepEqual(producer, {id: 'producer'});
  assert.deepEqual(wire.slice(2), [
    ['connectTransport', {transportId: '2', dtlsParameters}],
    ['produce', {transportId: '1', kind: 'audio', rtpParameters, source: 'mic'}],
  ]);
  lifecycle.dispose();
  assert.deepEqual(phases, ['send:closed', 'recv:closed']);
  assert.equal(lifecycle.receive('audio'), undefined);
});

test('permission expansion creates split Firefox receive and repair replaces only audio', async () => {
  const {lifecycle, native, wire, phases} = fixture('Firefox120');
  await lifecycle.prepare(profile, new Set(), ice, 1);
  assert.deepEqual(wire, []);
  const receiveAdded = async () => {
    assert.equal(lifecycle.receive('video')?.id, '2');
    assert.equal(lifecycle.receive('audio')?.id, '3');
  };
  await lifecycle.expand(profile, actions, 1, receiveAdded);
  const video = lifecycle.receive('video');
  const audio = lifecycle.receive('audio');
  assert.ok(audio);
  const replaced = await lifecycle.replace(lifecycle.receiveSlot('audio'), 1, () => {
    assert.equal(lifecycle.receive('audio'), undefined);
    assert.equal(lifecycle.receive('video'), video);
  });
  assert.equal(replaced?.id, '4');
  assert.equal(lifecycle.receive('audio'), replaced);
  assert.equal(lifecycle.receive('video'), video);
  assert.deepEqual(native.map(t => t.closed), [false, false, true, false]);
  assert.deepEqual(wire, [
    ['createTransport', {direction: 'send'}],
    ['createTransport', {direction: 'recv', receiveKind: 'video'}],
    ['createTransport', {direction: 'recv', receiveKind: 'audio'}],
    ['closeTransport', {transportId: '3'}],
    ['createTransport', {direction: 'recv', receiveKind: 'audio'}],
  ]);
  assert.deepEqual(phases, ['recv-audio:closed']);
  assert.equal(await lifecycle.replace('recv-audio', 1, () => assert.fail('Already repaired')), undefined);
  lifecycle.dispose();
  assert.deepEqual(phases, ['recv-audio:closed', 'send:closed', 'recv:closed', 'recv-audio:closed']);
});

test('Firefox without the split profile uses the untyped receive slot', async () => {
  const {lifecycle, wire} = fixture('Firefox120');
  await lifecycle.prepare({...profile, separateReceiveKinds: false}, new Set(['subscribe']), ice, 1);
  assert.deepEqual(wire, [['createTransport', {direction: 'recv'}]]);
  assert.equal(lifecycle.receive('audio'), lifecycle.receive('video'));
});

test('superseded expansion closes a late allocation and rejects stale transport callbacks', async () => {
  const {lifecycle, holdAllocation, native, wire, supersede} = fixture('Firefox120');
  await lifecycle.prepare(profile, new Set(['publish_audio']), ice, 1);
  let finish!: (allocation: {id: string}) => void;
  holdAllocation(new Promise(resolve => { finish = resolve; }));
  const expansion = lifecycle.expand(profile, actions, 1, async () => assert.fail('Superseded expansion'));
  supersede();
  finish({id: 'late'});
  await expansion;
  assert.deepEqual(wire, [
    ['createTransport', {direction: 'send'}],
    ['createTransport', {direction: 'recv', receiveKind: 'video'}],
    ['closeTransport', {transportId: 'late'}],
  ]);
  await assert.rejects(new Promise((resolve, reject) =>
    native[0].emit('connect', {dtlsParameters: {}}, resolve, reject)), /Obsolete transport/);
  assert.equal(lifecycle.receive('video'), undefined);
});

test('superseded join does not instantiate a late transport', async () => {
  const {lifecycle, holdAllocation, native, wire, supersede} = fixture('Firefox120');
  let requested!: () => void;
  const started = new Promise<void>(resolve => { requested = resolve; });
  let finish!: (allocation: {id: string}) => void;
  holdAllocation(new Promise<{id: string}>(resolve => { finish = resolve; }), requested);
  const joining = lifecycle.prepare(profile, actions, ice, 1);
  await started;
  supersede();
  finish({id: 'late'});
  await assert.rejects(joining, /Media setup superseded/);
  assert.deepEqual(wire, [['createTransport', {direction: 'send'}], ['closeTransport', {transportId: 'late'}]]);
  assert.deepEqual(native, []);
});

test('repair backoff stays escalated across window expiry until slot is marked healthy', async () => {
  let now = 1_000;
  const {lifecycle} = fixture('Chrome111', () => now);
  await lifecycle.prepare(profile, new Set(['publish_audio']), ice, 1);

  assert.ok(await lifecycle.replace('send', 1, () => {}));
  now += 30_000;
  assert.ok(await lifecycle.replace('send', 1, () => {}));
  now += 60_000;
  assert.ok(await lifecycle.replace('send', 1, () => {}));

  now += 10 * 60_000 + 1_000;
  assert.ok(await lifecycle.replace('send', 1, () => {}));
  now += 30_000;
  assert.equal(lifecycle.canReplace('send'), false);
  assert.equal(await lifecycle.replace('send', 1, () => {}), undefined);

  now += 210_000;
  lifecycle.markHealthy('send');
  now += 10 * 60_000 + 1_000;
  assert.ok(await lifecycle.replace('send', 1, () => {}));
  now += 30_000;
  assert.equal(lifecycle.canReplace('send'), true);
});
