import {twiceAtOnce} from './fixtures/replay.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {createConnection, createServer as createTcpServer, type Socket} from 'node:net';
import {test} from 'node:test';
import {WebSocket} from 'ws';
import {start} from '../packages/server/src/index.js';
import {nodeControl} from './fixtures/node-control.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';

const fixture = await nodeControl(import.meta.url);

function connectWs(url: string) {
  const ws = new WebSocket(url);
  const events: {event: string; data: any}[] = [];
  const waiters = new Map<number, (message: any) => void>();
  let seq = 0;
  ws.on('message', raw => {
    const m = JSON.parse(decodeRawData(raw));
    if (m.id !== undefined && waiters.has(m.id)) {
      const done = waiters.get(m.id)!;
      waiters.delete(m.id);
      done(m);
    } else if (m.event) {
      events.push({event: m.event, data: m.data});
    }
  });
  ws.on('error', () => {});
  const ready = once(ws, 'open');
  const request = (method: string, data: unknown = {}, opId?: string) => new Promise<any>((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${method} timed out`)); }, 8000);
    waiters.set(id, msg => { clearTimeout(timer); resolve(msg); });
    ws.send(JSON.stringify(opId ? {id, method, opId, data} : {id, method, data}));
  });
  return {ws, ready, request, events};
}

type Chaos = {
  app: Awaited<ReturnType<typeof start>>;
  base: string;
  signal: string;
  room: string;
  sockets: WebSocket[];
  mint: (subject: string, extra?: Record<string, unknown>) => Promise<any>;
  cleanup: () => Promise<void>;
};

async function chaos(options: {rtcPort: number; workerCount?: number; testFaults?: boolean; kind?: string}): Promise<Chaos> {
  const app = await start({port: 0, rtcPort: options.rtcPort, workerCount: options.workerCount ?? 1, testFaults: options.testFaults});
  const base = 'http://127.0.0.1:' + (app.server.address() as {port: number}).port;
  const signal = base.replace('http:', 'ws:') + '/signal';
  const room = `chaos-${options.kind ?? 'test'}-` + randomUUID();
  const sockets: WebSocket[] = [];
  const mint = async (subject: string, extra: Record<string, unknown> = {}) => (await fetch(base + '/v1/grants', {
    method: 'POST',
    headers: {authorization: `Bearer ${fixture.alpha.secret}`},
    body: JSON.stringify({room, subject, ...extra}),
  })).json();
  return {
    app,
    base,
    signal,
    room,
    sockets,
    mint,
    cleanup: async () => {
      for (const ws of sockets) ws.terminate();
      await app.close();
    },
  };
}

test('idempotent signaling opId deduplicates createTransport and shutdown sends 1001 going-away', {timeout: 15_000}, async () => {
  const {app, signal, sockets, mint, cleanup} = await chaos({rtcPort: 50182, kind: 'idempotent'});
  try {
    const client = connectWs(signal);
    sockets.push(client.ws);
    await client.ready;
    const joined = await client.request('join', {...await mint('alice'), protocol: 1, signalingContinuity: 1});
    assert.ok(joined.result?.signalingResumeKey);

    const opId = randomUUID();
    const first = await client.request('createTransport', {direction: 'recv'}, opId);
    const second = await client.request('createTransport', {direction: 'recv'}, opId);
    assert.ok(first.result?.id);
    assert.equal(second.error, undefined);
    assert.equal(second.result.id, first.result.id);

    const conflict = await client.request('createTransport', {direction: 'send'}, opId);
    assert.equal(conflict.error?.code, 'opid_conflict');

    const errOpId = randomUUID();
    const failed = await client.request('closeProducer', {producerId: 'nonexistent'}, errOpId);
    assert.equal(failed.error?.code, 'scope_mismatch');
    const retryDiff = await client.request('createTransport', {direction: 'send'}, errOpId);
    assert.equal(retryDiff.error, undefined);
    assert.ok(retryDiff.result?.id);

    const closed = once(client.ws, 'close');
    await app.close();
    const [code, reason] = await closed;
    assert.equal(code, 1001);
    assert.equal(reason.toString(), 'gateway_shutdown');
  } finally {
    await cleanup();
  }
});

test('post-resumeSignal consumer still receives producerClosed on the new socket', {timeout: 20_000}, async () => {
  const {signal, sockets, mint, cleanup} = await chaos({rtcPort: 50185, kind: 'resume-consumer'});
  try {
    const pub = connectWs(signal);
    const sub = connectWs(signal);
    sockets.push(pub.ws, sub.ws);
    await Promise.all([pub.ready, sub.ready]);

    const pubJoin = await pub.request('join', {...await mint('pub'), protocol: 1});
    const subJoin = await sub.request('join', {...await mint('sub'), protocol: 1, signalingContinuity: 1});
    const pubTx = await pub.request('createTransport', {direction: 'send'});
    const subTx = await sub.request('createTransport', {direction: 'recv'});
    const prod = await pub.request('produce', {
      transportId: pubTx.result.id,
      kind: 'audio',
      source: 'mic',
      rtpParameters: {
        codecs: [{mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2}],
        encodings: [{ssrc: 44444}],
      },
    });
    assert.ok(prod.result?.id);

    const cons = await sub.request('consume', {
      transportId: subTx.result.id,
      producerId: prod.result.id,
      rtpCapabilities: subJoin.result.rtpCapabilities,
    });
    assert.ok(cons.result?.id);

    const oldClosed = once(sub.ws, 'close');
    sub.ws.terminate();
    await oldClosed;

    const resumed = connectWs(signal);
    sockets.push(resumed.ws);
    await resumed.ready;
    const resumeReply = await resumed.request('resumeSignal', {key: subJoin.result.signalingResumeKey, cursor: 0});
    assert.equal(resumeReply.result?.connection, subJoin.result.connection);

    await pub.request('closeProducer', {producerId: prod.result.id});
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !resumed.events.some(e => e.event === 'producerClosed' && e.data?.id === prod.result.id)) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(
      resumed.events.some(e => e.event === 'producerClosed' && e.data?.id === prod.result.id),
      `expected producerClosed on resumed socket, saw: ${JSON.stringify(resumed.events)}`,
    );
    assert.ok(pubJoin.result?.connection);
  } finally {
    await cleanup();
  }
});

test('room churn tears down rooms and volumes listeners cleanly', {timeout: 20_000}, async () => {
  const {base, signal, cleanup} = await chaos({rtcPort: 50184, kind: 'churn'});
  const mint = async (room: string, subject: string) => (await fetch(base + '/v1/grants', {
    method: 'POST',
    headers: {authorization: `Bearer ${fixture.alpha.secret}`},
    body: JSON.stringify({room, subject}),
  })).json();
  try {
    for (let i = 0; i < 10; i++) {
      const room = `churn-${i}-${randomUUID()}`;
      const c = connectWs(signal);
      await c.ready;
      assert.ok((await c.request('join', {...await mint(room, 'u-' + i), protocol: 1})).result?.connection);
      await c.request('leave', {});
      c.ws.close();
    }
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.workers[0].participants, 0);
    const metricsRes = await fetch(base + '/metrics');
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.text();
    assert.match(metrics, /flock_authority_available 1/);
    assert.match(metrics, /flock_degraded 0/);
    assert.match(metrics, /flock_event_loop_lag_seconds\{quantile="0\.99"\}/);
    assert.match(metrics, /^flock_joins_total\{result="ok"\} 10$/m);
    assert.match(metrics, /^flock_joins_total\{result="failed"\} 0$/m);
    assert.match(metrics, /flock_workers_available 1/);
    assert.match(metrics, /flock_process_resident_memory_bytes \d+/);
  } finally {
    await cleanup();
  }
});

test('moderation receipt fails closed until an in-flight hung peer request drains', {timeout: 20_000}, async () => {
  const {base, signal, room, sockets, mint, cleanup} = await chaos({rtcPort: 50187, testFaults: true, kind: 'drain'});
  try {
    const bystander = connectWs(signal);
    sockets.push(bystander.ws);
    await bystander.ready;
    assert.ok((await bystander.request('join', {...await mint('bystander'), protocol: 1})).result?.connection);

    const victim = connectWs(signal);
    sockets.push(victim.ws);
    await victim.ready;
    assert.ok((await victim.request('join', {...await mint('victim'), protocol: 1})).result?.connection);

    const hung = victim.request('testHangRequest', {durationMs: 2800}).catch(() => undefined);
    await new Promise(r => setTimeout(r, 100));

    const opId = 'kick-drain-' + randomUUID();
    const mod = await fetch(base + '/v1/moderation', {
      method: 'POST',
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({kind: 'remove_participant', room, subject: 'victim', operation_id: opId}),
    });
    assert.equal(mod.status, 200);

    await new Promise(r => setTimeout(r, 1800));
    const mid = await (await fetch(base + '/v1/operations/' + opId, {
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
    })).json();
    assert.equal(mid.enforcement?.delivered_at, null, 'Moderation receipt sent prematurely while peer request still hung!');

    await hung;
    const deadline = Date.now() + 6000;
    let delivered: any = null;
    while (Date.now() < deadline) {
      const check = await (await fetch(base + '/v1/operations/' + opId, {
        headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      })).json();
      if (check.enforcement?.delivered_at) { delivered = check.enforcement; break; }
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(delivered?.delivered_at, 'Moderation receipt never delivered after hung request drained');
  } finally {
    await cleanup();
  }
});

test('TCP fault proxy between gateway and Control verifies blackhole, reset and clean recovery', {timeout: 25_000}, async () => {
  const realControl = new URL(process.env.CONTROL_URL ?? 'http://127.0.0.1:8020');
  let mode: 'normal' | 'blackhole' | 'reset' = 'normal';
  const activeSockets = new Set<Socket>();
  const proxy = createTcpServer(client => {
    activeSockets.add(client);
    client.once('close', () => activeSockets.delete(client));
    if (mode === 'reset') {
      client.destroy();
      return;
    }
    if (mode === 'blackhole') {
      return;
    }
    const upstream = createConnection({host: realControl.hostname, port: Number(realControl.port || 80)});
    activeSockets.add(upstream);
    upstream.once('close', () => activeSockets.delete(upstream));
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxy.address() as {port: number}).port;
  const savedControlUrl = process.env.CONTROL_URL;
  process.env.CONTROL_URL = `http://127.0.0.1:${proxyPort}`;

  let app: Awaited<ReturnType<typeof start>> | undefined;
  const sockets: WebSocket[] = [];
  try {
    app = await start({port: 0, rtcPort: 50188, workerCount: 1});
    const base = 'http://127.0.0.1:' + (app.server.address() as {port: number}).port;
    const signal = base.replace('http:', 'ws:') + '/signal';
    const room = 'chaos-tcp-' + randomUUID();
    const mint = (subject: string) => fetch(base + '/v1/grants', {
      method: 'POST',
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({room, subject}),
    });

    const alice = connectWs(signal);
    sockets.push(alice.ws);
    await alice.ready;
    const grantRes = await mint('alice');
    assert.equal(grantRes.status, 200);
    assert.ok((await alice.request('join', {...await grantRes.json(), protocol: 1})).result?.connection);

    mode = 'reset';
    const resetRes = await mint('bob');
    assert.equal(resetRes.status, 503);
    assert.equal((await resetRes.json()).code, 'control_unavailable');
    assert.equal(alice.ws.readyState, WebSocket.OPEN, 'Active call dropped on transient Control TCP reset');

    mode = 'blackhole';
    await new Promise(r => setTimeout(r, 1500));
    mode = 'normal';
    for (const s of activeSockets) s.destroy();

    const recoveredGrant = await mint('bob');
    assert.equal(recoveredGrant.status, 200);
    const opId = 'tcp-recover-' + randomUUID();
    const kickRes = await fetch(base + '/v1/moderation', {
      method: 'POST',
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({kind: 'remove_participant', room, subject: 'alice', operation_id: opId}),
    });
    assert.equal(kickRes.status, 200);
    const deadline = Date.now() + 5000;
    let delivered = false;
    while (Date.now() < deadline) {
      const op = await (await fetch(base + '/v1/operations/' + opId, {
        headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      })).json();
      if (op.enforcement?.delivered_at) { delivered = true; break; }
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(delivered, true, 'Moderation failed to deliver after TCP fault proxy healed');
  } finally {
    mode = 'normal';
    for (const ws of sockets) ws.terminate();
    if (app) await app.close();
    for (const s of activeSockets) s.destroy();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    if (savedControlUrl === undefined) delete process.env.CONTROL_URL;
    else process.env.CONTROL_URL = savedControlUrl;
  }
});

test('lobbyWake fires for WebSocket decideLobby and REST /v1/rooms/manage without waking on enter/leave or sending lobbyChanged to guests', {timeout: 20_000}, async () => {
  const {base, signal, room, sockets, mint, cleanup} = await chaos({rtcPort: 50191, kind: 'lobby-wake'});
  try {
    const host = connectWs(signal);
    sockets.push(host.ws);
    await host.ready;
    const hostGrant = await mint('host', {role: 'host', meeting_type: 'restricted'});
    const hostEntered = await host.request('enterLobby', hostGrant);
    assert.equal(hostEntered.result?.status, 'admitted');
    const hostJoined = await host.request('join', {...hostGrant, protocol: 1});
    assert.ok(hostJoined.result?.connection);

    const guest1 = connectWs(signal);
    sockets.push(guest1.ws);
    await guest1.ready;
    const g1Grant = await mint('guest-1', {role: 'guest'});
    assert.equal((await guest1.request('enterLobby', g1Grant)).result?.status, 'waiting');

    const guest2 = connectWs(signal);
    sockets.push(guest2.ws);
    await guest2.ready;
    const g2Grant = await mint('guest-2', {role: 'guest'});
    assert.equal((await guest2.request('enterLobby', g2Grant)).result?.status, 'waiting');

    const guest3 = connectWs(signal);
    sockets.push(guest3.ws);
    await guest3.ready;
    const g3Grant = await mint('guest-3', {role: 'guest'});
    assert.equal((await guest3.request('enterLobby', g3Grant)).result?.status, 'waiting');
    guest3.ws.close();
    await new Promise(r => setTimeout(r, 150));

    assert.equal(guest1.events.filter(e => e.event === 'lobbyChanged').length, 0, 'guest1 must never receive lobbyChanged');
    assert.equal(guest1.events.filter(e => e.event === 'lobbyWake').length, 0, 'guest1 must not wake on other guest enter/leave');
    assert.equal(guest2.events.filter(e => e.event === 'lobbyChanged').length, 0, 'guest2 must never receive lobbyChanged');
    assert.equal(guest2.events.filter(e => e.event === 'lobbyWake').length, 0, 'guest2 must not wake on other guest enter/leave');
    assert.ok(host.events.some(e => e.event === 'lobbyChanged'), 'host must receive lobbyChanged');

    const snap = await host.request('lobbySnapshot');
    const entry1 = snap.result.waiting.find((e: any) => e.subject === 'guest-1');
    const entry2 = snap.result.waiting.find((e: any) => e.subject === 'guest-2');
    assert.ok(entry1 && entry2);
    const decideRes = await host.request('decideLobby', {
      decision: 'admit',
      entries: [{id: entry1.id, revision: entry1.revision}],
      operation_id: randomUUID(),
    });
    assert.ok(!decideRes.error, JSON.stringify(decideRes));
    await new Promise(r => setTimeout(r, 100));
    assert.ok(guest1.events.some(e => e.event === 'lobbyWake'), 'guest1 must receive lobbyWake on WebSocket decideLobby');
    assert.equal(guest1.events.filter(e => e.event === 'lobbyChanged').length, 0, 'guest1 must still never receive lobbyChanged');

    const g2WakesBefore = guest2.events.filter(e => e.event === 'lobbyWake').length;
    const restRes = await fetch(base + '/v1/rooms/manage', {
      method: 'POST',
      headers: {authorization: `Bearer ${fixture.alpha.secret}`},
      body: JSON.stringify({
        room,
        session: hostGrant.session,
        actor: 'host',
        action: 'decide',
        decision: 'admit',
        entries: [{id: entry2.id, revision: entry2.revision}],
        operation_id: randomUUID(),
      }),
    });
    assert.equal(restRes.status, 200, await restRes.clone().text());
    await new Promise(r => setTimeout(r, 100));
    assert.ok(
      guest2.events.filter(e => e.event === 'lobbyWake').length > g2WakesBefore,
      'guest2 must receive lobbyWake on REST /v1/rooms/manage decide',
    );
    assert.equal(guest2.events.filter(e => e.event === 'lobbyChanged').length, 0, 'guest2 must never receive lobbyChanged');
  } finally {
    await cleanup();
  }
});

for (const fresh of [false,true]) test('paired signaling commands with ' + (fresh?'different IDs':'shared IDs'), {timeout: 30000}, async t => {
  const {signal, sockets, mint, cleanup} = await chaos({rtcPort: 50841, kind: 'paired'});
  const methods = new Set<string>();
  const connect = async () => {
    const client = connectWs(signal);
    sockets.push(client.ws);
    await client.ready;
    return client;
  };
  const paired = (client: ReturnType<typeof connectWs>) => async (method: string, data: unknown = {}, opId = randomUUID()) => {
    methods.add(method);
    let first = true;
    const [a,b] = await Promise.all(twiceAtOnce(t,()=>{
      const repeat = fresh && !first;
      first = false;
      const payload = repeat && data && typeof data==='object' && 'operation_id' in data ? {...data,operation_id:randomUUID()} : data;
      return client.request(method,payload,repeat?randomUUID():opId);
    }));
    assert.equal(a.error, undefined, method + ' first: ' + JSON.stringify(a.error));
    assert.equal(b.error, undefined, method + ' replay: ' + JSON.stringify(b.error));
    if (fresh && (['sendChat','react'].includes(method) || (method==='roomDataWrite' && data && typeof data==='object' && 'channel' in data && data.channel==='chat'))) {
      if(method!=='react')assert.notEqual(a.result.id,b.result.id);
    } else if (method !== 'mediaEvidence') assert.deepEqual(a.result, b.result, method);
    return a.result;
  };
  try {
    const host = await connect(), member = await connect();
    const ask = paired(host), other = paired(member);
    const actions = ['publish_video','publish_screen','subscribe','manage_data','send_data','read_data','use_captions','capture_transcription'];
    const joined = await ask('join', {...await mint('host', {role:'host', meeting_type:'restricted', actions}), signalingContinuity:1});
    const ticket = await mint('member', {role:'member'});
    await other('enterLobby', ticket);
    const {waiting} = await ask('lobbySnapshot');
    await ask('decideLobby', {decision:'admit', entries:waiting, operation_id:randomUUID()});
    const sub = await other('join', {...ticket, signalingContinuity:1});
    await ask('setRole', {subject:'member', role:'cohost', operation_id:randomUUID()});
    const page = await ask('rosterSnapshot', {limit:1});
    await ask('rosterSnapshot', {next:page.next});
    await ask('rosterDeltas', {cursor:page.cursor});
    const chatId = randomUUID();
    const chat = await ask('sendChat', {text:'once'}, chatId);
    assert.equal((await host.request('sendChat', {text:'changed'}, chatId)).error?.code, 'opid_conflict');
    await ask('pinChat', {message:chat.id});
    const poll = await ask('createPoll', {question:'Which?',options:['A','B']});
    const stillOpen=await host.request('createPoll',{question:'Which?',options:['A','B']},randomUUID());
    assert.equal(stillOpen.result.id,poll.id);
    await ask('votePoll', {poll:poll.id, option:0});
    await ask('closePoll', {poll:poll.id});
    await ask('setHand', {raised:true});
    await ask('react', {emoji:'👍'});
    const daily = await ask('dailySnapshot');
    assert.equal(daily.messages.length, fresh?2:1);
    assert.equal(daily.polls.length, 1);
    assert.deepEqual(daily.polls[0].tallies, [1,0]);
    await other('dailySnapshot');
    for (const event of ['chat','reaction','hands','dailyActivity']) {
      const expected = event==='dailyActivity'?4:fresh && event!=='hands'?2:1;
      assert.equal(member.events.filter(e=>e.event===event).length,expected,event);
    }
    const reopened=await host.request('createPoll',{question:'Which?',options:['A','B']},randomUUID());
    assert.notEqual(reopened.result.id,poll.id);
    await ask('roomDataConfigure',{channel:'chat',policy:{mode:'append',write:'all'}});
    await ask('roomDataWrite',{channel:'chat',value:'once'});
    assert.equal((await ask('roomDataSnapshot')).channels[0].entries.length,fresh?2:1);
    assert.equal((await ask('roomDataReplay',{sequence:0})).sequence,fresh?3:2);
    await ask('roomDataConfigure',{channel:'state',policy:{mode:'state',write:'self'}});
    await ask('roomDataWrite',{channel:'state',value:true});
    assert.equal((await ask('roomDataSnapshot')).sequence,fresh?5:4);
    await ask('roomDataWrite',{channel:'state',value:null,remove:true});
    assert.equal((await ask('roomDataSnapshot')).sequence,fresh?6:5);
    await ask('toggleCaptions',{enabled:false});
    await ask('toggleCapture',{enabled:true,outputs:{video:false,transcription:true}});
    await ask('toggleTranscription',{enabled:false});
    const tx = await ask('createTransport',{direction:'send'});
    await ask('restartIce',{transportId:tx.id});
    await ask('connectTransport',{transportId:tx.id,dtlsParameters:tx.dtlsParameters});
    const {id:producerId} = await ask('produce',{transportId:tx.id,kind:'video',source:'camera',rtpParameters:{
      codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000}],encodings:[{ssrc:88123}],rtcp:{cname:'pair'}}});
    await ask('pauseProducer',{producerId});
    await ask('resumeProducer',{producerId});
    const rx = await other('createTransport',{direction:'recv'});
    const rtpCapabilities = sub.rtpCapabilities;
    await other('setReceiveCapabilities',{rtpCapabilities});
    await other('setReceiverDemand',{revision:1,visible:[{producerId,spatialLayer:0,temporalLayer:0}],pins:[]});
    const {id:consumerId} = await other('consume',{transportId:rx.id,producerId,rtpCapabilities});
    await other('resume',{consumerId});
    await other('requestKeyFrame',{consumerId});
    await other('mediaEvidence');
    assert.equal((await other('mediaInventory')).consumers.length,1);
    await other('closeConsumer',{consumerId});
    await ask('closeProducer',{producerId});
    await ask('closeTransport',{transportId:tx.id});
    await ask('renew',{token:(await mint('host',{role:'host',actions})).token});
    const recovered = paired(await connect());
    await recovered('resumeSignal',{key:joined.signalingResumeKey,cursor:0});
    await recovered('moderateParticipant',{subject:'absent',kind:'ban_subject',operation_id:randomUUID()});
    await recovered('leaving');
    await recovered('leave');
    const source = readFileSync(new URL('../packages/server/src/index.ts',import.meta.url),'utf8');
    const commands = Array.from(source.matchAll(/case ['"]([a-zA-Z]+)['"]:/g), match=>match[1]).filter(name=>!name.startsWith('test'));
    assert.deepEqual(methods,new Set([...commands,'join','enterLobby','resumeSignal']));
  } finally { await cleanup(); }
});

test('two immediate gateway ping ticks leave a healthy socket connected', async t => {
  const ticks = new Map<number, (()=>void)[]>();
  const real = globalThis.setInterval;
  t.mock.method(globalThis,'setInterval', (callback:()=>void, ms:number) => {
    ticks.set(ms,[...ticks.get(ms)??[],callback]);
    return real(callback,ms);
  });
  const {signal,sockets,mint,cleanup} = await chaos({rtcPort:50842,kind:'ticks'});
  try {
    const client=connectWs(signal);
    sockets.push(client.ws);
    await client.ready;
    assert.ok((await client.request('join',await mint('timer'))).result);
    const frame=JSON.stringify({id:500,method:'sendChat',data:{text:'repeat'}});
    twiceAtOnce(t,()=>client.ws.send(frame));
    assert.equal((await client.request('dailySnapshot')).result.messages.length,1);
    await client.request('sendChat',{text:'repeat'});
    assert.equal((await client.request('dailySnapshot')).result.messages.length,2);
    const closed = once(client.ws,'close');
    for(const ms of [200,250,500,1000,5000,10000,15000,30000]){
      assert.ok(ticks.has(ms),String(ms));
      for(const tick of ticks.get(ms)!) twiceAtOnce(t,tick);
    }
    const response = await Promise.race([client.request('mediaInventory'),closed.then(()=>null)]);
    assert.ok(response?.result);
  } finally {await cleanup();}
});
