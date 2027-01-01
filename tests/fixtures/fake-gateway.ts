import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import type {TestContext} from 'node:test';
import {WebSocketServer} from 'ws';
import {decodeRawData} from '../../packages/server/src/ws-data.js';

export class FakeTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  contentHint = '';
  constructor(readonly kind: 'audio' | 'video', readonly deviceId = kind + '-device') { super(); }
  stop() { this.readyState = 'ended'; }
  getSettings() { return {deviceId: this.deviceId}; }
}

export function fakeDevices(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  const denied = new Set<string>();
  const captured: FakeTrack[] = [];
  const constraints: MediaStreamConstraints[] = [];
  const gate = {wait: Promise.resolve()};
  const capture = async (kind: 'audio' | 'video', deviceId?: string) => {
    await gate.wait;
    if (denied.has(kind)) throw Object.assign(new Error('Permission denied'), {name: 'NotAllowedError'});
    const track = new FakeTrack(kind, deviceId);
    captured.push(track);
    return {getTracks: () => [track]};
  };
  const listed = [{kind: 'audioinput', deviceId: 'audio-device', label: 'Desk mic'}, {kind: 'videoinput', deviceId: 'video-device', label: ''}];
  const requested = (rule: unknown) => typeof rule === 'object' && rule !== null && 'deviceId' in rule
    ? Object.values(rule.deviceId as Record<string, string>)[0] : undefined;
  Object.defineProperty(globalThis, 'navigator', {configurable: true, value: {userAgent: 'test', mediaDevices: {
    addEventListener() {}, removeEventListener() {},
    enumerateDevices: async () => listed,
    getDisplayMedia: () => capture('video', 'screen'),
    getUserMedia: (request: MediaStreamConstraints) => {
      constraints.push(request);
      return request.video ? capture('video', requested(request.video)) : capture('audio', requested(request.audio));
    },
  }}});
  const stream = globalThis.MediaStream;
  globalThis.MediaStream = class { constructor(readonly tracks: unknown[]) {} getTracks() { return this.tracks; } } as never;
  t.after(() => {
    Object.defineProperty(globalThis, 'navigator', original);
    globalThis.MediaStream = stream;
  });
  return {denied, captured, constraints, gate, listed, live: () => captured.filter(track => track.readyState === 'live')};
}

export function fakeMediaDevice() {
  let produced = 0;
  const send = Object.assign(new EventEmitter(), {
    id: 'send', direction: 'send', closed: false, connectionState: 'connected', observer: new EventEmitter(),
    close() { this.closed = true; this.observer.emit('close'); },
    async produce({track, appData}: {track: FakeTrack; appData: {source: string}}) {
      return Object.assign(new EventEmitter(), {
        id: `${appData.source}-${++produced}`, kind: track.kind, track, closed: false, paused: false, rtpParameters: {codecs: [], encodings: []},
        close() { this.closed = true; }, pause() { this.paused = true; }, resume() { this.paused = false; },
        async replaceTrack(next: {track: FakeTrack}) { this.track = next.track; },
      });
    },
  });
  return {handlerName: 'Chrome111', rtpCapabilities: {codecs: []}, sendRtpCapabilities: {codecs: []}, load: async () => {}, createSendTransport: () => send};
}

export async function fakeGateway(t: TestContext, reply: (method: string, data: any) => unknown = () => undefined) {
  const server = new WebSocketServer({port: 0, host: '127.0.0.1'});
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const requests: {method: string; data: any}[] = [];
  const held = new Set<string>();
  server.on('connection', socket => socket.on('message', raw => {
    const {id, method, data} = JSON.parse(decodeRawData(raw));
    requests.push({method, data});
    if (held.has(method)) return;
    const result = reply(method, data);
    if (result instanceof Error) socket.send(JSON.stringify({id, error: {code: (result as Error & {code: string}).code, message: result.message}}));
    else socket.send(JSON.stringify({id, result: result ?? {id: 'server-id'}}));
  }));
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  return {
    url: 'ws://127.0.0.1:' + address.port,
    requests, held,
    count: (method: string) => requests.filter(request => request.method === method).length,
    send(event: string, data: unknown) { for (const client of server.clients) client.send(JSON.stringify({event, data})); },
    drop(code = 1001, reason = 'gateway_shutdown') { for (const client of server.clients) client.close(code, reason); },
  };
}
