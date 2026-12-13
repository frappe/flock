import {demoOrigin} from './stack-urls';
import {expect, test} from '@playwright/test';

test('a stalled high camera layer falls back while lower RTP stays live', async ({browser}) => {
  const context = await browser.newContext({
    permissions: browser.browserType().name() === 'firefox' ? [] : ['camera', 'microphone'],
  });
  const demoUrl = new URL(process.env.SEAMLESS_DEMO ?? demoOrigin);
  demoUrl.searchParams.set('videoCodec', 'vp8');
  const demo = demoUrl.href;
  const room = 'simulcast-fallback-' + Date.now();
  try {
    const sender = await context.newPage();
    const receiver = await context.newPage();
    await sender.addInitScript(() => {
      const pcs: RTCPeerConnection[] = [];
      (window as any).fallbackPeers = pcs;
      window.RTCPeerConnection = new Proxy(RTCPeerConnection, {
        construct(target, args: [RTCConfiguration]) {
          const pc = new target(...args);
          pcs.push(pc);
          return pc;
        },
      });
    });
    for (const [page, subject] of [[sender, 'sender'], [receiver, 'receiver']] as const) {
      await page.goto(demo);
      await page.locator('#room').fill(room);
      await page.locator('#subject').fill(subject);
      await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
    }
    await sender.evaluate(() => (window as any).finch.publishCamera());
    const producer = await sender.evaluate(async () => {
      const inventory = await (window as any).finch.mediaInventory();
      return inventory.producers.find((row: any) => row.kind === 'video').id as string;
    });
    const nativeLayer = () => receiver.evaluate(async id => {
      const inventory = await (window as any).finch.mediaInventory();
      return inventory.consumers.find((row: any) => row.producerId === id);
    }, producer);
    await expect.poll(async () => (await nativeLayer())?.currentLayers?.spatialLayer ?? -1,
      {timeout: 12000}).toBeGreaterThan(0);

    await receiver.evaluate(id => {
      const video = document.getElementById(id) as HTMLVideoElement;
      const frames: {at: number; width: number; rtpTimestamp?: number}[] = [];
      (window as any).fallbackFrames = frames;
      const observe: VideoFrameRequestCallback = (_now, frame) => {
        frames.push({at: performance.timeOrigin + frame.presentationTime,
          width: frame.width, rtpTimestamp: frame.rtpTimestamp});
        video.requestVideoFrameCallback(observe);
      };
      video.requestVideoFrameCallback(observe);
    }, producer);
    await expect.poll(() => receiver.evaluate(() => (window as any).fallbackFrames.length)).toBeGreaterThan(3);
    const before = await nativeLayer();
    const current = before.currentLayers.spatialLayer as number;
    expect(current).toBeGreaterThan(0);
    const until = await sender.evaluate(async layer => {
      const rtcSender = ((window as any).fallbackPeers as RTCPeerConnection[])
        .flatMap(pc => pc.getSenders()).find(track => track.track?.kind === 'video')!;
      const parameters = rtcSender.getParameters();
      if (!parameters.encodings[layer]?.active) throw Error('Expected a live enhancement encoding');
      for (const encoding of parameters.encodings.slice(layer)) encoding.active = false;
      const start = Date.now();
      await rtcSender.setParameters(parameters);
      return {start, done: Date.now()};
    }, current);
    await expect.poll(async () => (await nativeLayer())?.currentLayers?.spatialLayer,
      {timeout: 5000, intervals: [25, 50]}).toBeLessThan(current);
    const after = await nativeLayer();
    const switchedAt = Date.now();
    await expect.poll(() => receiver.evaluate(at =>
      (window as any).fallbackFrames.filter((frame: {at: number}) => frame.at > at).length, switchedAt),
    {timeout: 5000}).toBeGreaterThan(5);
    const frames = await receiver.evaluate(() => (window as any).fallbackFrames as {at: number}[]);
    const first = frames.findLastIndex(frame => frame.at <= until.start);
    expect(first).toBeGreaterThanOrEqual(0);
    const transition = frames.slice(first);
    const worst = Math.max(...transition.slice(1).map((frame, i) => frame.at - transition[i].at));
    console.log('SIMULCAST_FALLBACK_PROOF', JSON.stringify({until, switchedAt, before, after, worst, frames: transition}));
    expect(after.id).toBe(before.id);
    expect(worst).toBeLessThanOrEqual(2000);
  } finally {
    await context.close();
  }
});
