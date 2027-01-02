import assert from 'node:assert/strict';
import {once} from 'node:events';
import {test} from 'node:test';
import type {Grant} from '../packages/server/src/auth.js';
import {renewParticipantConnection} from '../packages/server/src/renewal.js';
import {renewMedia} from '../packages/core/src/renewal.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

function gate<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const done = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return {done, resolve, reject};
}

function gateway() {
  const events: string[] = [];
  const old = {project: 'project', room: 'room', connection: 'local', role: 'cohost', exp: 120} as Grant;
  const grant = {...old, role: 'member', actions: ['publish_audio', 'publish_video'], exp: 200} as Grant;
  const other = {grant: {...old, connection: 'remote'}, consumers: new Map([
    ['camera', {producerId: 'camera', close: () => events.push('remote camera closed')}],
    ['mic', {producerId: 'mic', close: () => events.push('remote mic closed')}],
  ])};
  const peer = {
    grant: old,
    authority: 5000,
    shard: {lease: 7000},
    transports: new Map([['transport', {transport: {id: 'transport'}}]]),
    producers: new Map([
      ['camera', {kind: 'video', appData: {source: 'camera'}, close: () => events.push('camera closed')}],
      ['mic', {kind: 'audio', appData: {source: 'mic'}, close: () => events.push('mic closed')}],
    ]),
    consumers: new Map([['receive', {producerId: 'remote', close: () => events.push('local receive closed')}]]),
    timer: undefined as NodeJS.Timeout | undefined,
  };
  const consumed = gate<Grant>();
  const barrier = gate<void>();
  const closing = gate<void>();
  let boot = 1000;
  const relay = {iceServers: [], relayUnavailable: true};
  const adapters = {
    nowBoot: () => boot,
    nowWall: () => 101000,
    consumeGrant: async (request: Record<string, unknown>) => {
      const {operation_id, ...fields} = request;
      assert.match(String(operation_id), /^[a-f0-9-]{36}$/);
      assert.deepEqual(fields, {token: 'fresh', project: 'project', room: 'room', protocol: 1, renew_connection: 'local'});
      events.push('consume');
      return consumed.done;
    },
    assertAuthority: () => {events.push('assert authority');},
    refreshCaptions: (connection: string, demoted: boolean) => {
      assert.equal(peer.grant, grant);
      assert.equal(connection, 'local');
      assert.equal(demoted, true);
      events.push('caption authority');
    },
    producerClosed: (_receiver: unknown, id: string) => {events.push('producer closed ' + id);},
    receiverEvicted: (id: string) => {events.push('receiver evicted ' + id);},
    barrier: () => {events.push('barrier'); closing.resolve(); return barrier.done;},
    reconcile: () => {events.push('reconcile');},
    deadline: async (transport: {id: string}, authority: number, lease: number) => {
      events.push(`deadline ${transport.id} ${authority} ${lease}`);
    },
    refreshOrigins: async () => {
      assert.equal(peer.grant, grant);
      assert.equal(peer.authority, 99900);
      events.push('origins');
    },
    relay: () => {events.push('relay'); return relay;},
    meterRenewal: (connection: string, expires: number) => {events.push(`meter ${connection} ${expires}`);},
    expire: () => assert.fail('renewal expired early'),
  };
  return {
    peer, grant, adapters, events, consumed, closing, barrier, relay,
    setBoot: (value: number) => {boot = value;},
    renew: () => renewParticipantConnection(peer, [peer, other], 'fresh', adapters),
  };
}

test('gateway closes denied media before extending deadlines or acknowledging renewal', async () => {
  const f = gateway();
  const renewed = f.renew();
  try {
    f.setBoot(1500);
    f.consumed.resolve(f.grant);
    await f.closing.done;
    assert.deepEqual(f.events, [
      'consume', 'assert authority', 'caption authority', 'remote camera closed', 'producer closed camera',
      'camera closed', 'local receive closed', 'receiver evicted remote', 'barrier',
    ]);
    assert.equal(f.peer.authority, 5000);
    assert.deepEqual([...f.peer.producers.keys()], ['mic']);
    f.barrier.resolve();
    assert.deepEqual(await renewed, {grant: f.grant, relay: f.relay});
    assert.deepEqual(f.events.slice(9), [
      'reconcile', 'deadline transport 99900 7000', 'origins', 'assert authority', 'relay', 'meter local 200',
    ]);
    assert.ok(f.peer.timer);
  } finally {
    clearTimeout(f.peer.timer);
  }
});

test('gateway rejects a grant that arrives at the old deadline without reopening media', async () => {
  const f = gateway();
  const renewed = f.renew();
  f.setBoot(5000);
  f.consumed.resolve(f.grant);
  await assert.rejects(renewed, {code: 'authority_expired', message: 'Late renewal'});
  assert.deepEqual(f.events, ['consume', 'assert authority']);
  assert.equal(f.peer.grant.exp, 120);
  assert.deepEqual([...f.peer.producers.keys()], ['camera', 'mic']);
});

function sdk(withBlockedSender = true) {
  const events: string[] = [];
  const oldIce = [{urls: 'turn:old'}];
  const newIce = [{urls: 'turn:new'}];
  const transportSet = {ice: {iceServers: oldIce}, all: () => [send, recv, undefined] as const};
  const reply = {actions: ['subscribe'], expires_in: 200, iceServers: newIce, rtpCapabilities: {codecs: []}};
  const sender = gate<void>();
  const repair = {done: sender.done, renewed: false};
  const released = gate<void>();
  const nominated = gate<void>();
  const freshReceiveStats = gate<RTCStatsReport>();
  let current = true;
  let receiveReads = 0;
  const nomination = (port: number) => new Map([
    ['transport', {type: 'transport', selectedCandidatePairId: 'pair'}],
    ['pair', {type: 'candidate-pair', localCandidateId: 'candidate'}],
    ['candidate', {id: 'candidate', type: 'local-candidate', candidateType: 'relay', usernameFragment: 'same', port}],
  ]) as RTCStatsReport;
  const send = {
    id: 'send',
    closed: false,
    getStats: async () => new Map() as RTCStatsReport,
    updateIceServers: async () => {events.push('send update');},
    restartIce: async () => {events.push('send restart'); throw Error('sender refresh failed');},
  };
  const recv = {
    id: 'recv',
    closed: false,
    getStats: async () => {
      if (++receiveReads === 1) return nomination(1000);
      events.push('receive nomination');
      nominated.resolve();
      return freshReceiveStats.done;
    },
    updateIceServers: async ({iceServers}: {iceServers: RTCIceServer[]}) => {
      assert.deepEqual(iceServers, newIce);
      events.push('receive update');
    },
    restartIce: async () => {events.push('receive restart');},
  };
  const adapters = {
    isCurrent: () => current,
    applyActions: () => {events.push('close denied media'); return false;},
    transports: transportSet,
    selectIceServers: (ice: RTCIceServer[]) => ice,
    senderRepairs: () => withBlockedSender ? [repair] : [],
    restartIce: async (id: string) => {events.push('signal ' + id); return {iceLite: true, usernameFragment: 'x', password: 'x'};},
    selectionFailed: () => new Error('fresh relay path not selected'),
    expand: async () => {events.push('expand');},
    restoreSubscriptions: async () => {events.push('restore subscriptions');},
    schedule: (expires: number) => {events.push('schedule ' + expires);},
    close: () => {events.push('close call'); released.resolve();},
    reportError: (error: Error) => {events.push(error.message);},
  };
  return {
    adapters, reply, events, transportSet, oldIce, sender, repair, released, nominated,
    nominate: () => freshReceiveStats.resolve(nomination(1001)), supersede: () => {current = false;},
  };
}

test('SDK waits for a fresh receive relay port while deferring blocked sender refresh', async () => {
  const f = sdk();
  const renew = renewMedia(f.reply, f.adapters);
  await f.nominated.done;
  assert.equal(f.repair.renewed, true);
  assert.deepEqual(f.events, ['close denied media', 'receive update', 'signal recv', 'receive restart', 'receive nomination']);
  f.nominate();
  await renew;
  assert.deepEqual(f.events.slice(5), ['expand', 'restore subscriptions', 'schedule 200']);
  f.sender.resolve();
  await f.released.done;
  assert.deepEqual(f.events.slice(8), ['send update', 'signal send', 'send restart', 'close call', 'sender refresh failed']);
});

test('SDK ignores a deferred sender refresh after the activation is superseded', async () => {
  const f = sdk();
  const renew = renewMedia(f.reply, f.adapters);
  await f.nominated.done;
  f.nominate();
  await renew;
  f.supersede();
  f.sender.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.events.includes('send update'), false);
  assert.equal(f.events.includes('close call'), false);
});

test('SDK applies renewed actions and expiry during a relay outage without ICE refresh', async () => {
  const f = sdk();
  await renewMedia({...f.reply, relayUnavailable: true, iceServers: []}, f.adapters);
  assert.equal(f.transportSet.ice.iceServers, f.oldIce);
  assert.equal(f.repair.renewed, true);
  assert.deepEqual(f.events, ['close denied media', 'expand', 'restore subscriptions', 'schedule 200']);
});

test('SDK reconnects when renewal cannot nominate a fresh relay', async (t) => {
  const {WebSocketServer} = await import('ws');
  const {Call} = await import('../packages/core/src/engine.js');
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const reply = {actions: [], connection: 'peer', session: 's', incarnation: 1, expires_in: 300};
  server.on('connection', socket => socket.on('message', raw => {
    const {id, method} = JSON.parse(decodeRawData(raw));
    const result = method === 'renew' ? {...reply, iceServers: [{urls: 'turn:next'}]} : reply;
    socket.send(JSON.stringify({id, result}));
  }));

  const grant = {token: 'fixture', project: 'project', room: 'room', session: 's', incarnation: 1};
  const grantRequests: string[] = [];
  const call = new Call({recovery: {freshGrant: async reason => {
    grantRequests.push(reason);
    return grant;
  }}});
  t.after(async () => {
    await call.leave();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  await call.connect('ws://127.0.0.1:' + address.port);
  await call.join(grant);

  let offset = 0;
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + offset);
  const stats = new Map([
    ['pair', {type: 'candidate-pair', selected: true, localCandidateId: 'relay'}],
    ['relay', {id: 'relay', type: 'local-candidate', candidateType: 'relay', port: 1000}],
  ]);
  const transport = {
    id: 'receive', closed: false,
    async getStats() {
      if (offset) offset += 5000;
      return stats;
    },
    async updateIceServers() {},
    async restartIce() {offset = 1;},
    close() {this.closed = true;},
  };
  type CallTransportsHolder = {transports: {all: () => Array<typeof transport | undefined>}};
  const holder: CallTransportsHolder = call as never;
  const lifecycle = holder.transports;
  t.mock.method(lifecycle, 'all', () => [undefined, transport, undefined]);

  const states: Array<string | undefined> = [];
  const recovered = gate<void>();
  call.onRecoveryChange = state => {
    states.push(state);
    if (state === undefined) recovered.resolve();
  };
  await assert.rejects(call.renew(), {code: 'ice_refresh_failed'});
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([recovered.done, new Promise<void>((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Call did not reconnect after stale relay nomination')), 1500);
    })]);
  } finally {
    clearTimeout(timeout);
  }
  assert.deepEqual(states, ['recovering', 'media_pending', undefined]);
  assert.deepEqual(grantRequests, ['renew', 'reconnect']);
  assert.equal(call.state, 'joined');
});
