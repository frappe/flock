import {expect, test, type BrowserContext, type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {demoOrigin} from './stack-urls';

test.describe.configure({mode:'parallel'});

type Signal = {id?: string; method?: string; data?: {replaces?: string; producerId?: string; producerReplacement?: number}};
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

const looksLikeChrome = () => {
  Object.defineProperty(Navigator.prototype, 'userAgentData', {configurable: true, get: () => undefined});
  Object.defineProperty(Navigator.prototype, 'userAgent', {configurable: true, get: () => 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Ladybird/1.0 Chrome/159.0.0.0 Safari/537.36'});
};
const shareCount = (page: Page) => page.evaluate(async () => {
  const media = await (window as any).finch.mediaInventory();
  return [(window as any).finch.getPublications().filter((p: any) => p.source === 'screen').length, media.consumers.length];
});
const joinCall = async (context: BrowserContext, room: string, subject: string, options: {av1?: boolean; refuse?: (message: Signal) => boolean} = {}) => {
  const page = await context.newPage();
  await page.addInitScript(shareScreen);
  if (options.av1 === false) await page.addInitScript(looksLikeChrome);
  const {refuse} = options;
  if (refuse) await page.routeWebSocket('**/signal', socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const message: Signal = JSON.parse(String(raw));
      if (refuse(message)) socket.send(JSON.stringify({id: message.id, error: {code: 'refused', message: 'Refused by the test'}}));
      else server.send(JSON.stringify(message));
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

test('a screen share uses AV1 until a browser that is not known to handle it joins', async ({browser}) => {
  const context = await browser.newContext(), room = 'screen-codec-' + randomUUID();
  try {
    const join = (subject: string, av1 = true) => joinCall(context, room, subject, {av1});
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

test('the gateway ends a replaced share that its presenter leaves open, and late viewers see one share', async ({browser}) => {
  const context = await browser.newContext(), room = 'screen-codec-' + randomUUID();
  try {
    const presenter = await joinCall(context, room, 'presenter', {refuse: message => message.method === 'closeProducer'});
    const viewer = await joinCall(context, room, 'viewer');
    const older = await joinCall(context, room, 'older', {refuse: message => { delete message.data?.producerReplacement; return false; }});
    await presenter.locator('#screen').click();
    await Promise.all([keepsPlaying(viewer), keepsPlaying(older)]);
    const original = await receivedShare(viewer);
    await joinCall(context, room, 'other', {av1: false});
    await expect.poll(() => sentCodec(presenter), {timeout: 15_000}).toBe('video/VP9');
    await expect.poll(() => receivedShare(older), {intervals: [50]}).not.toBe(original);
    const seen = [await shareCount(older)];
    const late = await joinCall(context, room, 'late');
    for (const until = Date.now() + 5_000; Date.now() < until;) { seen.push(await shareCount(late), await shareCount(older)); await late.waitForTimeout(100); }
    expect(seen.every(([shares, consumers]) => shares <= 1 && consumers <= 1), JSON.stringify(seen)).toBe(true);
    await Promise.all([keepsPlaying(viewer), keepsPlaying(older), keepsPlaying(late)]);
    expect(await receivedShare(viewer)).not.toBe(original);
    await expect.poll(() => presenter.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length)).toBe(1);
  } finally { await context.close(); }
});

test('a screen share stays up when its new codec cannot start, then changes on a later try', async ({browser}) => {
  const context = await browser.newContext(), room = 'screen-codec-' + randomUUID();
  try {
    let refusing = true, refused = 0;
    const presenter = await joinCall(context, room, 'presenter', {refuse: message => refusing && message.method === 'produce' && message.data?.replaces !== undefined && ++refused > 0});
    const viewer = await joinCall(context, room, 'viewer');
    await presenter.locator('#screen').click();
    await keepsPlaying(viewer);
    const original = await receivedShare(viewer);
    await watchPicture(viewer);
    const late = await joinCall(context, room, 'late', {av1: false});
    await expect.poll(() => refused, {timeout: 15_000}).toBeGreaterThan(1);
    expect(await receivedShare(viewer)).toBe(original);
    await keepsPlaying(viewer);
    refusing = false;
    await expect.poll(() => sentCodec(presenter), {timeout: 20_000}).toBe('video/VP9');
    await expect.poll(() => receivedShare(viewer), {timeout: 10_000}).not.toBe(original);
    await Promise.all([keepsPlaying(viewer), keepsPlaying(late)]);
    expect(await viewer.evaluate(() => (window as any).picture.missing)).toBe(0);
  } finally { await context.close(); }
});

test('a camera can restart while a screen share changes codec', async ({browser}) => {
  const context = await browser.newContext(), room = 'screen-codec-' + randomUUID();
  try {
    let replaced: string | undefined;
    const presenter = await joinCall(context, room, 'presenter', {refuse: message => message.method === 'closeProducer' && message.data?.producerId === replaced});
    const viewer = await joinCall(context, room, 'viewer');
    const publish = (source: string) => presenter.evaluate(async name => { await (window as any).finch.publish(name); }, source);
    const live = () => presenter.evaluate(async () => (await (window as any).finch.mediaInventory()).producers.length);
    await publish('mic');
    await publish('camera');
    await publish('screen');
    await expect.poll(() => receivedShare(viewer)).toBeTruthy();
    replaced = await receivedShare(viewer);
    await joinCall(context, room, 'other', {av1: false});
    await expect.poll(live, {timeout: 15_000, intervals: [50]}).toBe(4);
    await presenter.evaluate(() => (window as any).finch.unpublish('camera'));
    expect(await live()).toBe(3);
    await publish('camera');
    expect(await live()).toBe(4);
    await expect.poll(live, {timeout: 10_000}).toBe(3);
    await keepsPlaying(viewer);
  } finally { await context.close(); }
});
