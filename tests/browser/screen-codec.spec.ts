import {expect, test, type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {demoOrigin} from './stack-urls';

type Caps = {codecs?: Array<{mimeType?: string; preferredPayloadType?: number; parameters?: {apt?: number}}>};
const withoutAv1 = (caps: Caps): Caps => {
  const av1 = new Set(caps.codecs?.flatMap(c => c.mimeType?.toLowerCase() === 'video/av1' ? [c.preferredPayloadType] : []));
  return {...caps, codecs: caps.codecs?.filter(c => !av1.has(c.preferredPayloadType) && !av1.has(c.parameters?.apt))};
};
const shareScreen = () => {
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const paint = canvas.getContext('2d')!;
    let frame = 0;
    setInterval(() => {
      paint.fillStyle = '#fff';
      paint.fillRect(0, 0, 1280, 720);
      paint.fillStyle = '#111';
      paint.font = '28px sans-serif';
      for (let line = 0; line < 20; line++) paint.fillText(`Line ${line + frame} of a shared document`, 40, 60 + line * 32);
      frame++;
    }, 100);
    return canvas.captureStream(10);
  };
};
const sentCodec = (page: Page) => page.evaluate(() => (window as any).finch.publications.get('screen')?.rtpParameters.codecs[0].mimeType as string | undefined);
const receivedShare = (page: Page) => page.evaluate(() => (window as any).finch.getPublications().find((p: any) => p.source === 'screen')?.id as string | undefined);
const decoded = (page: Page) => page.evaluate(async () => {
  const id = (window as any).finch.getPublications().find((p: any) => p.source === 'screen')?.id;
  return (await (window as any).finch.inboundStats()).find((s: any) => s.producerId === id && s.kind === 'video')?.framesDecoded ?? 0;
});
const watchPicture = (page: Page) => page.evaluate(() => {
  const w = window as any, probe = document.createElement('canvas').getContext('2d', {willReadFrequently: true})!;
  w.picture = {samples: 0, missing: 0, shares: new Set()};
  const look = () => {
    const videos = [...document.querySelectorAll<HTMLVideoElement>('#remote video')];
    probe.clearRect(0, 0, 1, 1);
    if (videos.length === 1) probe.drawImage(videos[0], 0, 0, 1, 1);
    w.picture.samples++;
    if (!probe.getImageData(0, 0, 1, 1).data[3]) w.picture.missing++;
    w.picture.shares.add(w.finch.getPublications().filter((p: any) => p.source === 'screen').length);
    requestAnimationFrame(look);
  };
  look();
});
const keepsPlaying = async (page: Page) => {
  await expect.poll(() => decoded(page), {timeout: 15_000}).toBeGreaterThan(5);
  const before = await decoded(page);
  await expect.poll(() => decoded(page)).toBeGreaterThan(before + 10);
};

test('a screen share uses AV1 until someone who cannot decode it joins', async ({browser}) => {
  const context = await browser.newContext(), room = 'screen-codec-' + randomUUID();
  try {
    const join = async (subject: string, av1 = true) => {
      const page = await context.newPage();
      await page.addInitScript(shareScreen);
      if (!av1) await page.routeWebSocket('**/signal', socket => {
        const server = socket.connectToServer();
        socket.onMessage(raw => {
          const message = JSON.parse(String(raw));
          if (message.data?.recvRtpCapabilities) message.data.recvRtpCapabilities = withoutAv1(message.data.recvRtpCapabilities);
          if (message.data?.rtpCapabilities) message.data.rtpCapabilities = withoutAv1(message.data.rtpCapabilities);
          server.send(JSON.stringify(message));
        });
        server.onMessage(raw => socket.send(raw));
      });
      await page.goto(demoOrigin);
      await page.locator('#room').fill(room);
      await page.locator('#subject').fill(subject);
      await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
      return page;
    };
    const presenter = await join('presenter'), viewer = await join('viewer');
    await presenter.locator('#screen').click();
    await expect.poll(() => sentCodec(presenter)).toBe('video/AV1');
    await keepsPlaying(viewer);
    const original = await receivedShare(viewer);
    await watchPicture(viewer);
    const late = await join('late', false);
    await expect.poll(() => sentCodec(presenter), {timeout: 15_000}).toBe('video/VP9');
    await expect.poll(() => receivedShare(viewer)).not.toBe(original);
    await Promise.all([keepsPlaying(viewer), keepsPlaying(late)]);
    const picture = await viewer.evaluate(() => { const {samples, missing, shares} = (window as any).picture; return {samples, missing, shares: [...shares]}; });
    expect(picture.samples).toBeGreaterThan(50);
    expect(picture).toMatchObject({missing: 0, shares: [1]});
    await expect.poll(() => presenter.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
  } finally { await context.close(); }
});
