#!/usr/bin/env tsx
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import {connect, createServer as createTcpServer, type AddressInfo} from 'node:net';
import {chromium} from '@playwright/test';
import {build} from 'esbuild';
import {connectSignaling, MEDIA_BROWSER_ARGS, mint, readSecret, type SignalPeer} from './reliability-harness.js';

type Meter = {up: number; down: number; requests: number; routes: Record<string, number>};
type Rates = {signalingUp: number; signalingDown: number; controlUp: number; controlDown: number; controlCalls: number; controlRoutes: Record<string, number>};

const browsers = Number(process.env.WIRE_BROWSERS ?? 4);
const members = Number(process.env.WIRE_MEMBERS ?? 30);
const seconds = Number(process.env.WIRE_SECONDS ?? 8);
const serverPort = Number(process.env.WIRE_SERVER_PORT ?? 7985);
const rtcPort = Number(process.env.WIRE_RTC_PORT ?? 49985);
const succeeded = (reply: {error?: {code: string}}) => { if (reply.error) throw new Error(`Benchmark request refused: ${reply.error.code}`); };
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const requestLine = 'POST /internal/v1/';
const portOf = (server: {address(): AddressInfo | string | null}) => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address');
  return address.port;
};

async function countingProxy(target: URL): Promise<{url: string; meter: Meter; close(): void}> {
  const meter: Meter = {up: 0, down: 0, requests: 0, routes: {}};
  const server = createTcpServer(client => {
    const upstream = connect(Number(target.port), target.hostname);
    let route = '', tail = '';
    const count = (bytes: number) => { if (route) meter.routes[route] = (meter.routes[route] ?? 0) + bytes; };
    client.on('data', (chunk: Buffer) => {
      meter.up += chunk.length;
      const text = tail + chunk.toString('latin1');
      meter.requests += text.split(requestLine).length - 1;
      tail = text.slice(1 - requestLine.length);
      route = /^POST \/internal\/v1\/(\S+)/.exec(chunk.toString('latin1', 0, 80))?.[1] ?? route;
      count(chunk.length);
    });
    upstream.on('data', (chunk: Buffer) => { meter.down += chunk.length; count(chunk.length); });
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return {url: `http://127.0.0.1:${portOf(server)}`, meter, close: () => server.close()};
}

const page = `
import {Call} from './packages/core/src/engine.ts';
const peers = [];
const Native = RTCPeerConnection;
window.RTCPeerConnection = class extends Native { constructor(...args) { super(...args); peers.push(this); } };
const calls = [];
window.bench = {
  async join(url, grant, publish) {
    const call = new Call({recovery: {freshGrant: async () => { throw new Error('unused'); }}});
    calls.push(call);
    await call.connect(url);
    await call.join(grant);
    if (publish) { await call.publishCamera(); await call.publishMic(); }
    await call.setReceiverDemand(1, {visible: [...call.getPublications()].filter(p => p.kind === 'video').map(p => ({producerId: p.id, spatialLayer: 0, temporalLayer: 2})), pins: []});
  },
  async show(layer) {
    let revision = 10;
    for (const call of calls) await call.setReceiverDemand(++revision, {visible: call.getPublications().filter(p => p.kind === 'video').map(p => ({producerId: p.id, spatialLayer: layer, temporalLayer: 2})), pins: []});
  },
  async media() {
    const total = {videoSent: 0, audioSent: 0, received: 0, frames: 0};
    for (const peer of peers) for (const row of (await peer.getStats()).values()) {
      if (row.type === 'outbound-rtp') total[row.kind + 'Sent'] += row.bytesSent + row.headerBytesSent;
      if (row.type === 'inbound-rtp') { total.received += row.bytesReceived + row.headerBytesReceived; total.frames += row.framesDecoded ?? 0; }
    }
    return total;
  },
  repairs: () => calls.flatMap(call => call.mediaHealth().filter(row => row.attempts > 0 || row.state === 'exhausted')),
  async leave() { for (const call of calls) await call.leave(); calls.length = 0; },
};`;

async function servePage(): Promise<Server> {
  const {outputFiles} = await build({
    stdin: {contents: page, resolveDir: process.cwd(), loader: 'ts'}, bundle: true, write: false, format: 'esm', target: 'es2022',
  });
  const script = outputFiles[0].text;
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/bench.js' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/bench.js' ? script : '<!doctype html><script type="module" src="/bench.js"></script>');
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return server;
}

const control = await countingProxy(new URL(process.env.CONTROL_URL ?? 'http://127.0.0.1:8020'));
process.env.CONTROL_URL = control.url;
const {start} = await import('../packages/server/src/index.js');
const app = await start({port: serverPort, rtcPort, workerCount: 1});
const gateway = `http://127.0.0.1:${serverPort}`;
const signaling = await countingProxy(new URL(gateway));
const signalUrl = signaling.url.replace('http', 'ws') + '/signal';
const secret = readSecret(process.env.FLOCK_CREDENTIALS);
const site = await servePage();
const browser = await chromium.launch({headless: true, args: MEDIA_BROWSER_ARGS});

async function during(ms: number, work: () => Promise<unknown> = async () => {}): Promise<Rates> {
  const before = {s: {...signaling.meter}, c: {...control.meter, routes: {...control.meter.routes}}};
  await Promise.all([sleep(ms), work()]);
  return {
    signalingUp: signaling.meter.up - before.s.up, signalingDown: signaling.meter.down - before.s.down,
    controlUp: control.meter.up - before.c.up, controlDown: control.meter.down - before.c.down,
    controlCalls: control.meter.requests - before.c.requests,
    controlRoutes: Object.fromEntries(Object.entries(control.meter.routes)
      .flatMap(([route, bytes]) => bytes > (before.c.routes[route] ?? 0) ? [[route, bytes - (before.c.routes[route] ?? 0)]] : [])),
  };
}

const report: Record<string, unknown> = {};
const peers: SignalPeer[] = [];
try {
  report.idleGateway = await during(4000);

  const view = await browser.newPage();
  await view.goto(`http://127.0.0.1:${portOf(site)}`);
  await view.waitForFunction('window.bench');
  const joinBrowser = async (room: string, index: number) => {
    const grant = await mint(gateway, secret, room, `browser-${index}`);
    await view.evaluate(`window.bench.join(${JSON.stringify(signalUrl)}, ${JSON.stringify(grant)}, true)`);
  };
  type Media = {videoSent: number; audioSent: number; received: number; frames: number};
  // SAFETY: the page script defines bench.media with this shape.
  const media = async () => await view.evaluate('window.bench.media()') as Media;
  const mediaDuring = async (ms: number) => {
    const from = await media(), wire = await during(ms), to = await media();
    return {...wire, videoSent: to.videoSent - from.videoSent, audioSent: to.audioSent - from.audioSent,
      received: to.received - from.received, frames: to.frames - from.frames};
  };

  const room = 'wire-' + randomUUID();
  const joinStart = {...signaling.meter};
  await joinBrowser(room, 0);
  await sleep(6000);
  report.aloneWithCamera = await mediaDuring(4000);
  for (let index = 1; index < browsers; index++) await joinBrowser(room, index);
  await view.evaluate('window.bench.show(0)');
  await sleep(4000);
  report.joinCall = {signalingUp: signaling.meter.up - joinStart.up, signalingDown: signaling.meter.down - joinStart.down};
  report.steadyCall = await mediaDuring(seconds * 1000);
  report.repairs = await view.evaluate('window.bench.repairs()');
  await view.evaluate('window.bench.leave()');

  const crowd = 'crowd-' + randomUUID();
  report.crowdJoin = await during(0, async () => {
    for (let offset = 0; offset < members; offset += 6) await Promise.all(Array.from({length: Math.min(6, members - offset)}, async (_, i) => {
      const grant = await mint(gateway, secret, crowd, `member-${offset + i}`, offset + i === 0 ? {actions: ['moderate_hands']} : {});
      const peer = await connectSignaling(signalUrl);
      peers[offset + i] = peer;
      const joined = await peer.request('join', {...grant, protocol: 1, signalingContinuity: 1});
      if (joined.error) throw new Error(`join: ${joined.error.code}`);
    }));
  });
  for (let index = 0; index < 60; index++) {
    const sent = await peers[index % members].request('sendChat', {text: `Message ${index} about the agenda, with enough words to look like a real sentence.`});
    if (sent.error) throw new Error(`sendChat: ${sent.error.code}`);
  }
  report.crowdSteady = await during(4000);
  report.crowdChat = await during(500, async () => {
    for (let index = 0; index < 10; index++) succeeded(await peers[index].request('sendChat', {text: `Reply ${index}`}));
  });
  report.crowdHands = await during(500, async () => {
    for (let index = 0; index < 10; index++) succeeded(await peers[index].request('setHand', {raised: true}));
  });
  report.crowdVotes = await during(500, async () => {
    const poll = await peers[0].request('createPoll', {question: 'Ship it this week?', options: ['Yes', 'No']});
    if (poll.error) throw new Error(`createPoll: ${poll.error.code}`);
    // SAFETY: createPoll replies with the poll view.
    const {id} = poll.result as {id: string};
    for (let index = 0; index < 10; index++) succeeded(await peers[index].request('votePoll', {poll: id, option: index % 2}));
  });
  report.capabilities = await during(0, async () => { await (await fetch(signaling.url + '/v1/rtp-capabilities')).text(); });
} finally {
  for (const peer of peers) peer.close();
  await browser.close();
  await app.close();
  site.close();
  signaling.close();
  control.close();
}
const text = JSON.stringify(report, null, 2);
if (process.env.WIRE_REPORT) writeFileSync(process.env.WIRE_REPORT, text + '\n');
console.log(text);
process.exit(0);
