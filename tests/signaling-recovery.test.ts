import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {test} from 'node:test';
import {WebSocket} from 'ws';
import {Call, type JoinGrant} from '../packages/core/src/engine.js';
import {start} from '../packages/server/src/index.js';
import {nodeControl} from './fixtures/node-control.js';

const fixture = await nodeControl(import.meta.url);

test('a lost signaling socket preserves transports and replays the roster without reading fresh authority', {timeout: 15_000}, async () => {
  const app = await start({port: 0, rtcPort: 51979});
  const base = 'http://127.0.0.1:' + (app.server.address() as {port: number}).port;
  const signal = base.replace('http:', 'ws:') + '/signal';
  const room = 'signal-recovery-' + randomUUID();
  const native = globalThis.WebSocket;
  let callSocket: WebSocket | undefined;
  let block = false;
  const callSockets: WebSocket[] = [];
  const trackSocket = (socket: WebSocket) => {
    callSocket = socket;
    callSockets.push(socket);
  };
  globalThis.WebSocket = class extends WebSocket {
    constructor(url: string) {
      super(url);
      trackSocket(this);
      if (block) this.once('open', () => this.terminate());
      this.on('error', () => {});
    }
  } as never;

  const mint = async (subject: string): Promise<JoinGrant> => {
    const response = await fetch(base + '/v1/grants', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + fixture.alpha.secret},
      body: JSON.stringify({room, subject, actions: ['subscribe']}),
    });
    assert.equal(response.status, 200);
    return response.json() as Promise<JoinGrant>;
  };
  let grantRequests = 0;
  const call = new Call({recovery: {async freshGrant() {
    grantRequests++;
    throw new Error('Control API down');
  }}});
  let guest = new WebSocket(signal);
  await once(guest, 'open');
  const exchange = async (method: string, data: unknown) => {
    const id = randomUUID();
    const reply = new Promise<any>(resolve => {
      const receive = (raw: Buffer) => {
        const message = JSON.parse(raw.toString());
        if (message.id !== id) return;
        guest.off('message', receive);
        resolve(message.result);
      };
      guest.on('message', receive);
    });
    guest.send(JSON.stringify({id, method, data}));
    return reply;
  };
  try {
    const response = await fetch(base + '/v1/grants', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + fixture.alpha.secret},
      body: JSON.stringify({room, subject: 'viewer', actions: []}),
    });
    assert.equal(response.status, 200);
    await call.connect(signal);
    await call.join(await response.json() as JoinGrant);
    let members: string[] = [];
    call.onParticipants = people => { members = people.map(person => person.subject); };
    let resumed!: () => void;
    const recovered = new Promise<void>(resolve => { resumed = resolve; });
    call.onRecoveryChange = state => { if (state === undefined) resumed(); };
    block = true;
    const closed = once(callSocket!, 'close');
    callSocket!.terminate();
    await closed;
    const joined = await exchange('join', {...await mint('publisher'), protocol: 1, signalingContinuity: 1});
    const transport = await exchange('createTransport', {direction: 'recv'});
    assert.ok(transport.id);
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(call.state, 'joined', 'socket loss must retain the active call');
    block = false;
    await recovered;
    assert.equal(grantRequests, 0);
    assert.equal(call.state, 'joined');
    await call.mediaInventory();
    for (let i = 0; i < 30 && !members.includes('publisher'); i++) {
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.ok(members.includes('publisher'));

    const previousSocket = guest;
    const fenced = once(previousSocket, 'close');
    guest = new WebSocket(signal);
    await once(guest, 'open');
    const resumedGuest = await exchange('resumeSignal', {key: joined.signalingResumeKey, cursor: 0});
    assert.equal(resumedGuest.connection, joined.connection);
    const [closeCode, closeReason] = await fenced;
    assert.equal(closeCode, 4008);
    assert.equal(closeReason.toString(), 'signal_replaced');
    assert.equal((await exchange('mediaInventory', {})).transports[0].id, transport.id);
    await exchange('leave', {});

    const ended = new Promise<Error>(resolve => { call.onError = resolve; });
    const denied = await fetch(base + '/v1/moderation', {
      method: 'POST',
      headers: {authorization: 'Bearer ' + fixture.alpha.secret},
      body: JSON.stringify({kind: 'remove_participant', room, subject: 'viewer', operation_id: randomUUID()}),
    });
    assert.equal(denied.ok, true);
    assert.equal((await ended as Error & {code?: string}).code, 'removed');
    assert.equal(call.state, 'closed');
    assert.equal(grantRequests, 0);
  } finally {
    await call.leave().catch(() => {});
    guest.terminate();
    for (const ws of callSockets) ws.terminate();
    globalThis.WebSocket = native;
    await app.close();
  }
});
