import {readFileSync} from 'node:fs';
import {expect, test} from '@playwright/test';
import {build} from 'esbuild';
import {gatewayOrigin, signalUrl} from './stack-urls';

const app = `
import {Call} from './packages/core/src/engine.ts';
const worker = URL.createObjectURL(new Blob([\`onrtctransform = ({transformer: {readable, writable}}) => readable.pipeThrough(new TransformStream({transform(frame, out) {
  const bytes = new Uint8Array(frame.data);
  for (let i = 1; i < bytes.length; i++) bytes[i] ^= 90;
  frame.data = bytes.buffer;
  out.enqueue(frame);
}})).pipeTo(writable);\`]));
const scramble = target => { target.transform = new RTCRtpScriptTransform(new Worker(worker), {}); };
window.media = [];
window.errors = [];
window.late = 0;
window.peers = new Set();
const {createOffer, createAnswer} = RTCPeerConnection.prototype;
RTCPeerConnection.prototype.createOffer = function (...args) {
  window.peers.add(this);
  window.late += this.getTransceivers().filter(x => x.direction !== 'stopped' && x.sender.track && !x.sender.transform).length;
  return createOffer.apply(this, args);
};
RTCPeerConnection.prototype.createAnswer = function (...args) {
  window.late += this.getTransceivers().filter(x => x.mid !== 'probator' && x.receiver.track.kind !== window.refuse && x.currentDirection === null && !x.receiver.transform).length;
  return createAnswer.apply(this, args);
};
window.enter = async (grant, url, hooked, refuse) => {
  window.refuse = refuse;
  const call = window.call = new Call({videoCodec: 'vp8', ...(hooked && {
    onRtpSender: (sender, {source}) => {
      if (window.refuse === 'async') return {then: done => done()};
      if (window.refuse === source) throw new Error('refused');
      window.media.push(source); scramble(sender);
    },
    onRtpReceiver: (receiver, media) => {
      if (window.refuse === media.kind) {
        if (window.thrown) return Promise.reject(new Error('late'));
        window.thrown = true;
        throw new Error('refused');
      }
      window.media.push(media); scramble(receiver);
    },
  })});
  call.onError = error => window.errors.push(error.message);
  await call.connect(url);
  await call.join(grant);
};
window.sent = async () => {
  const stats = await Promise.all([...window.peers].map(async peer => [...(await peer.getStats()).values()]));
  return stats.flat().filter(x => x.type === 'outbound-rtp').reduce((sum, x) => sum + x.bytesSent, 0);
};
window.received = async () => {
  const stats = await window.call.inboundStats(), of = kind => stats.filter(x => x.kind === kind);
  return {frames: of('video').reduce((sum, x) => sum + (x.framesDecoded ?? 0), 0), video: of('video').reduce((sum, x) => sum + x.bytesReceived, 0), audio: of('audio').reduce((sum, x) => sum + x.bytesReceived, 0)};
};
`;

test('RTP hooks run before negotiation, and a refusing hook fails only its own track', async ({browser}) => {
  const {outputFiles} = await build({stdin: {contents: app, resolveDir: process.cwd()}, bundle: true, format: 'iife', write: false});
  const {secret} = JSON.parse(readFileSync(`${process.env.FLOCK_DATA_DIR ?? '.dev/data'}/backend-alpha.json`, 'utf8')) as {secret: string};
  const context = await browser.newContext({permissions: ['camera', 'microphone']});
  await context.route('http://localhost/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html>'}));
  const room = 'rtp-hooks-' + Date.now();
  const enter = async (subject: string, hooked: boolean, refuse = '') => {
    const page = await context.newPage();
    await page.goto('http://localhost/');
    await page.addScriptTag({content: outputFiles[0].text});
    const response = await fetch(`${gatewayOrigin}/v1/grants`, {method: 'POST', headers: {authorization: `Bearer ${secret}`}, body: JSON.stringify({room, subject})});
    await page.evaluate(([grant, url, on, no]) => (window as any).enter(grant, url, on, no), [await response.json(), signalUrl, hooked, refuse] as const);
    return page;
  };
  try {
    const sender = await enter('sender', true, 'camera'), plain = await enter('plain', false);
    const received = (page: typeof sender) => page.evaluate(() => (window as any).received() as {frames: number; video: number; audio: number});
    const publish = (source: string) => sender.evaluate(name => (window as any).call.publish(name).then(() => {}), source);
    const producers = () => sender.evaluate(async () => (await (window as any).call.mediaInventory()).producers.map((x: {id: string}) => x.id) as string[]);
    const allow = (page: typeof sender) => page.evaluate(() => { (window as any).refuse = ''; });

    await expect(publish('camera')).rejects.toThrow('refused');
    await sender.evaluate(() => { (window as any).refuse = 'async'; });
    await expect(publish('camera')).rejects.toThrow('must not be async');
    expect(await producers()).toEqual([]);
    expect(await sender.evaluate(() => (window as any).sent())).toBe(0);

    await allow(sender);
    await publish('mic');
    await publish('camera');
    const receiver = await enter('receiver', true, 'video');
    await expect.poll(() => receiver.evaluate(() => (window as any).errors)).toEqual(['onRtpReceiver must not be async']);
    await expect.poll(async () => (await received(receiver)).audio, {timeout: 15_000}).toBeGreaterThan(2000);
    expect((await received(receiver)).video).toBe(0);

    await allow(receiver);
    await sender.evaluate(() => (window as any).call.unpublish('camera'));
    await publish('camera');
    await expect.poll(async () => (await received(receiver)).frames, {timeout: 15_000}).toBeGreaterThan(10);
    await expect.poll(async () => (await received(plain)).video).toBeGreaterThan(20_000);
    expect((await received(plain)).frames).toBe(0);

    expect(await sender.evaluate(() => (window as any).media)).toEqual(['mic', 'camera', 'camera']);
    const connection = await sender.evaluate(async () => (await (window as any).call.participants().next()).value.find((x: {subject: string}) => x.subject === 'sender').connection as string);
    const [mic, camera] = await producers();
    expect(await receiver.evaluate(() => (window as any).media)).toEqual([{producerId: mic, kind: 'audio', connection}, {producerId: camera, kind: 'video', connection}]);
    for (const page of [sender, receiver]) expect(await page.evaluate(() => (window as any).late)).toBe(0);
  } finally {
    await context.close();
  }
});
