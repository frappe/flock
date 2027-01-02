import type {TestContext} from 'node:test';
import {Call, type CallEvents, type CallOptions, type JoinGrant, type JoinOptions} from '@frappe/finch';
import {fakeDevices, fakeGateway, fakeMediaDevice, type FakeTrack} from './fake-gateway.js';

const me = {connection: 'me', subject: 'alice', name: 'Alice', role: 'host'};
const bob = {connection: 'c-bob', subject: 'bob', role: 'member'};
export const message = (id: string, subject: string, connection = subject === 'alice' ? 'me' : 'c-' + subject) => ({id, connection, subject, text: id, time: 1});

type Internals = {engine: {createMediaDevice: () => Promise<unknown>; onTrack: (track: FakeTrack, id: string, connection: string) => void; onMediaHealth: (rows: {id: string; state: string; attempts: number}[]) => void}};

const internals = (call: Call): Internals => call as never;

export async function setup(t: TestContext, {call: options, reply, join}: {call?: CallOptions; reply?: (method: string, data: any) => unknown; join?: Record<string, unknown>} = {}) {
  const media = fakeDevices(t);
  const people = [me, bob];
  const gateway = await fakeGateway(t, (method, data) => reply?.(method, data) ?? (method === 'join'
    ? {
      actions: ['publish_audio', 'publish_video', 'publish_screen', 'use_captions'], connection: 'me', session: 's', incarnation: 1,
      rtpCapabilities: {codecs: []}, iceServers: [], roster: {items: [...people], cursor: 1}, memberCount: people.length, ...join,
    }
    : method === 'lobbySnapshot' ? {role: 'host', waiting: []} : undefined));
  const call = new Call({reconnectTimeoutMs: 4000, ...options});
  const {engine} = internals(call);
  engine.createMediaDevice = async () => fakeMediaDevice();
  const grant = {token: 'token', protocol: 1, project: 'p', room: 'r', session: 's', incarnation: 1, signaling_url: gateway.url} as JoinGrant;
  const reasons: string[] = [];
  const events: [string, unknown][] = [];
  const record = (...names: (keyof CallEvents)[]) => { for (const name of names) call.on(name, payload => events.push([name, payload])); };
  const until = (check: () => boolean) => new Promise<void>(resolve => {
    if (check()) return resolve();
    const stop = call.subscribe(() => { if (check()) { stop(); resolve(); } });
  });
  t.after(() => call.leave());
  return {
    call, media, gateway, grant, reasons, events, record, until, people, engine,
    join: (extra: Partial<JoinOptions> = {}) => call.join({getGrant: async ({reason}) => { reasons.push(reason); return grant; }, ...extra}),
    async reconnect() {
      gateway.drop();
      await until(() => call.snapshot.status === 'reconnecting');
      await until(() => call.snapshot.status === 'joined' && !call.snapshot.mic.pending && !call.snapshot.camera.pending);
    },
  };
}

export function fakeElement() {
  let stream: {tracks: unknown[]} | null = null;
  return {
    muted: false, playsInline: false, paused: true, blocked: false, sink: '', ownerDocument: undefined,
    get srcObject() { return stream; }, set srcObject(next) { stream = next; },
    async play() { if (this.blocked) throw Object.assign(new Error('Blocked'), {name: 'NotAllowedError'}); this.paused = false; },
    pause() { this.paused = true; },
    async setSinkId(id: string) { this.sink = id; },
    getBoundingClientRect: () => ({width: 300, height: 200}),
  };
}
export const shown = (element: ReturnType<typeof fakeElement>) => element.srcObject?.tracks[0];
