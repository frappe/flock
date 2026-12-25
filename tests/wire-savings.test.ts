import {nodeControl} from './fixtures/node-control.js';
const fixture = await nodeControl(import.meta.url);
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import {WebSocket} from 'ws';
import {fingerprintText} from '../packages/core/src/caps-fingerprint.js';
import {HealthEvidence} from '../packages/core/src/health-evidence.js';
import {start} from '../packages/server/src/index.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const video = (ssrc: number) => ({codecs: [{mimeType: 'video/VP8', payloadType: 96, clockRate: 90000}], encodings: [0, 1, 2].map(layer => ({ssrc: ssrc + layer, scalabilityMode: 'L1T3'})), rtcp: {cname: `wire-${ssrc}`}});
const settle = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

async function gateway(rtcPort: number) {
  const app = await start({port: 0, rtcPort, workerCount: 1}), sockets: WebSocket[] = [], room = `wire-${randomUUID()}`;
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const grant = async (subject: string, extra: Record<string, unknown>) => await (await fetch(`${base}/v1/grants`, {method: 'POST', headers: {authorization: `Bearer ${fixture.alpha.secret}`}, body: JSON.stringify({room, subject, ...extra})})).json();
  async function member(subject: string, options: {grant?: Record<string, unknown>; join?: Record<string, unknown>} = {}) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/signal'), events: any[] = [], waiting = new Map<number, (reply: any) => void>();
    sockets.push(ws);
    await new Promise(resolve => ws.once('open', resolve));
    ws.on('message', raw => {
      const message = JSON.parse(decodeRawData(raw));
      if (message.event) events.push(message);
      else waiting.get(message.id)?.(message);
    });
    let next = 0;
    const ask = (method: string, data: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
      const id = ++next, timer = setTimeout(() => reject(new Error(`${method} timed out`)), 5000);
      waiting.set(id, reply => { clearTimeout(timer); waiting.delete(id); resolve(reply); });
      ws.send(JSON.stringify({id, method, data}));
    });
    const joined = await ask('join', {...await grant(subject, options.grant ?? {}), protocol: 1, ...options.join});
    assert.ok(joined.result, JSON.stringify(joined.error));
    return {ask, events, joined: joined.result, renewalGrant: () => grant(subject, options.grant ?? {})};
  }
  return {base, member, async close() { for (const ws of sockets) ws.terminate(); await app.close(); }};
}

test('capabilities cross the wire once and health polls carry only changes', async () => {
  const {base, member, close} = await gateway(50620);
  try {
    const compressed = await fetch(`${base}/v1/rtp-capabilities`, {headers: {'accept-encoding': 'gzip'}});
    const plain = await fetch(`${base}/v1/rtp-capabilities`, {headers: {'accept-encoding': 'identity'}});
    assert.equal(compressed.headers.get('content-encoding'), 'gzip');
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal(await compressed.text(), await plain.text());
    for (const [encoding, tag, status] of [
      ['gzip', compressed, 304], ['identity', plain, 304], ['identity', compressed, 200], ['gzip', plain, 200],
    ] as const) {
      const again = await fetch(`${base}/v1/rtp-capabilities`, {headers: {'accept-encoding': encoding, 'if-none-match': String(tag.headers.get('etag'))}});
      assert.equal(again.status, status);
      await again.arrayBuffer();
    }

    const alice = await member('alice', {join: {receiverDemandProtocol: 1}});
    const capabilities = alice.joined.rtpCapabilities, known = fingerprintText(JSON.stringify(capabilities));
    assert.ok(capabilities.codecs.length);
    assert.ok((await member('stale', {join: {knownRtpCapabilities: 'stale'}})).joined.rtpCapabilities);
    const bob = await member('bob', {join: {knownRtpCapabilities: known}});
    assert.equal(bob.joined.rtpCapabilities, undefined);
    assert.equal(bob.joined.storesReceiveCapabilities, true);
    const {token} = await bob.renewalGrant(), renewed = await bob.ask('renew', {token, knownRtpCapabilities: known});
    assert.equal(renewed.result.renewed, true, JSON.stringify(renewed.error));
    assert.equal(renewed.result.rtpCapabilities, undefined);

    const send = (await alice.ask('createTransport', {direction: 'send'})).result, receive = (await bob.ask('createTransport', {direction: 'recv'})).result;
    const producer = (await alice.ask('produce', {transportId: send.id, kind: 'video', source: 'camera', rtpParameters: video(620100)})).result;
    const subscribe = {transportId: receive.id, producerId: producer.id};
    assert.equal((await bob.ask('consume', subscribe)).error.code, 'capabilities_required');
    assert.ok((await bob.ask('setReceiveCapabilities', {rtpCapabilities: capabilities})).result);
    const consumer = (await bob.ask('consume', subscribe)).result;
    assert.equal(consumer.producerId, producer.id);

    const evidence = new HealthEvidence();
    const poll = async () => { const {result} = await bob.ask('mediaEvidence', evidence.request); return {result, seen: evidence.apply(result)}; };
    const first = await poll(), second = await poll();
    assert.deepEqual(first.seen.producers.map(({id, kind, expected}) => ({id, kind, expected})), [{id: producer.id, kind: 'video', expected: true}]);
    assert.deepEqual(first.seen.consumers, [{id: consumer.id, paused: true}]);
    assert.deepEqual(second.seen, first.seen);
    assert.deepEqual(Object.keys(second.result).sort(), ['base', 'seq']);
    const legacy = (await bob.ask('mediaEvidence', {detail: 'health'})).result;
    assert.equal(legacy.producers[0].id, producer.id);
    assert.ok(legacy.execution);
  } finally { await close(); }
});

test('an unwatched camera stops only for publishers that can pause, and restarts at once', async () => {
  const {member, close} = await gateway(50630);
  try {
    const join = {receiverDemandProtocol: 1, initialReceiverDemand: {revision: 1, visible: [], pins: []}};
    const modern = await member('modern', {join: {...join, demandPause: 1}}), legacy = await member('legacy', {join});
    const cameras: string[] = [];
    for (const [index, publisher] of [modern, legacy].entries()) {
      const transport = (await publisher.ask('createTransport', {direction: 'send'})).result;
      cameras.push((await publisher.ask('produce', {transportId: transport.id, kind: 'video', source: 'camera', rtpParameters: video(630100 + index * 10)})).result.id);
    }
    const demand = (publisher: typeof modern) => publisher.events.filter(event => event.event === 'producerDemand').at(-1)?.data.spatialLayer;
    await settle(3400);
    assert.equal(demand(modern), -1);
    assert.equal(demand(legacy), 0);
    assert.ok((await legacy.ask('setReceiverDemand', {revision: 2, visible: [{producerId: cameras[0], spatialLayer: 1, temporalLayer: 2}], pins: []})).result);
    await settle(50);
    assert.equal(demand(modern), 1);
    assert.ok((await legacy.ask('setReceiverDemand', {revision: 3, visible: [], pins: []})).result);
    await settle(1000);
    assert.equal(demand(modern), 1, 'a brief scroll must not stop the camera');
    await settle(2300);
    assert.equal(demand(modern), -1);
  } finally { await close(); }
});

test('room activity sends only what changed', async () => {
  const {member, close} = await gateway(50640);
  try {
    const host = await member('host', {grant: {actions: ['moderate_hands']}}), watcher = await member('watcher');
    const message = (await host.ask('sendChat', {text: 'agenda'})).result;
    const poll = (await host.ask('createPoll', {question: 'Ready?', options: ['Yes', 'No']})).result;
    await watcher.ask('votePoll', {poll: poll.id, option: 0});
    await host.ask('pinChat', {message: message.id});
    await watcher.ask('dailySnapshot');
    const activity = watcher.events.filter(event => event.event === 'dailyActivity').map(event => event.data);
    assert.deepEqual(activity.map(data => Object.keys(data)), [['polls'], ['polls'], ['pinned']]);
    assert.deepEqual(activity[1].polls[0].tallies, [1, 0]);
    assert.equal(activity[2].pinned.id, message.id);

    await host.ask('setHand', {raised: true});
    await watcher.ask('dailySnapshot');
    watcher.events.length = 0;
    const late = await member('late');
    assert.equal(late.joined.daily.hands[0].connection, host.joined.connection);
    await watcher.ask('dailySnapshot');
    assert.equal(watcher.events.some(event => event.event === 'hands'), false);
  } finally { await close(); }
});
