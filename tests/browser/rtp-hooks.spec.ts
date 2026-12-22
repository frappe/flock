import {readFileSync} from 'node:fs';
import {expect, test} from '@playwright/test';
import {build} from 'esbuild';
import {gatewayOrigin, signalUrl} from './stack-urls';

const app = `
import {Call} from './packages/core/src/index.ts';
const worker = URL.createObjectURL(new Blob([\`onrtctransform = ({transformer: {readable, writable}}) => readable.pipeThrough(new TransformStream({transform(frame, out) {
  const bytes = new Uint8Array(frame.data);
  for (let i = 1; i < bytes.length; i++) bytes[i] ^= 90;
  frame.data = bytes.buffer;
  out.enqueue(frame);
}})).pipeTo(writable);\`]));
const scramble = target => { target.transform = new RTCRtpScriptTransform(new Worker(worker), {}); };
window.media = [];
window.enter = async (grant, url, hooked) => {
  const call = window.call = new Call({videoCodec: 'vp8', ...(hooked && {
    onRtpSender: (sender, media) => { window.media.push(media.source); if (window.refuse) throw new Error('refused'); scramble(sender); },
    onRtpReceiver: (receiver, media) => { window.media.push(media.kind); scramble(receiver); },
  })});
  await call.connect(url);
  await call.join(grant);
};
window.received = async () => {
  const stats = await window.call.inboundStats();
  return {frames: stats.find(x => x.kind === 'video')?.framesDecoded ?? 0, bytes: stats.reduce((sum, x) => sum + x.bytesReceived, 0)};
};
`;

test('RTP hooks see every sender and receiver before media flows, and a refusing hook sends nothing', async ({browser}) => {
  const {outputFiles} = await build({stdin: {contents: app, resolveDir: process.cwd()}, bundle: true, format: 'iife', write: false});
  const {secret} = JSON.parse(readFileSync(`${process.env.FLOCK_DATA_DIR ?? '.dev/data'}/backend-alpha.json`, 'utf8')) as {secret: string};
  const context = await browser.newContext({permissions: ['camera', 'microphone']});
  await context.route('http://localhost/', route => route.fulfill({contentType: 'text/html', body: '<!doctype html>'}));
  const room = 'rtp-hooks-' + Date.now();
  const enter = async (subject: string, hooked: boolean) => {
    const page = await context.newPage();
    await page.goto('http://localhost/');
    await page.addScriptTag({content: outputFiles[0].text});
    const response = await fetch(`${gatewayOrigin}/v1/grants`, {method: 'POST', headers: {authorization: `Bearer ${secret}`}, body: JSON.stringify({room, subject})});
    await page.evaluate(([grant, url, on]) => (window as any).enter(grant, url, on), [await response.json(), signalUrl, hooked] as const);
    return page;
  };
  try {
    const sender = await enter('sender', true), receiver = await enter('receiver', true), plain = await enter('plain', false);
    const received = (page: typeof sender) => page.evaluate(() => (window as any).received() as {frames: number; bytes: number});

    await sender.evaluate(() => { (window as any).refuse = true; });
    await expect(sender.evaluate(() => (window as any).call.publish('camera'))).rejects.toThrow('refused');
    await receiver.waitForTimeout(1500);
    expect((await received(receiver)).bytes).toBe(0);

    await sender.evaluate(() => { (window as any).refuse = false; });
    await sender.evaluate(async () => { await (window as any).call.publish('mic'); await (window as any).call.publish('camera'); });
    await expect.poll(async () => (await received(receiver)).frames, {timeout: 15_000}).toBeGreaterThan(10);
    await expect.poll(async () => (await received(plain)).bytes).toBeGreaterThan(20_000);
    expect((await received(plain)).frames).toBe(0);
    expect(await sender.evaluate(() => (window as any).media)).toEqual(['camera', 'mic', 'camera']);
    expect((await receiver.evaluate(() => (window as any).media)).sort()).toEqual(['audio', 'video']);
  } finally {
    await context.close();
  }
});
