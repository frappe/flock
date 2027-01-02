import { expect, test, type Page } from '@playwright/test';
import type { Call, CallStatus } from '../../packages/core/src/call/index.js';
import { demoOrigin } from './stack-urls';

declare global {
  interface Window { call: Call; seen: CallStatus[] }
}

const participantCount = (page: Page) => page.evaluate(() => window.call.snapshot.participantCount);

const other = (page: Page) => page.evaluate(() => {
  const remote = window.call.snapshot.participants.find(participant => !participant.isLocal);
  return remote && { muted: remote.mic.muted, camera: remote.camera.enabled, screen: remote.screen.enabled };
});

const framesOf = (page: Page, source: 'camera' | 'screen', local: boolean) => page.evaluate(([wanted, mine]) => {
  const participant = window.call.snapshot.participants.find(({ isLocal }) => isLocal === mine);
  const video = document.querySelector<HTMLVideoElement>(`video[data-participant="${participant?.id}"][data-source="${wanted}"]`);
  return video?.getVideoPlaybackQuality().totalVideoFrames ?? 0;
}, [source, local] as const);

const audioEnergy = (page: Page) => page.evaluate(async () => {
  const stats = await window.call.diagnostics.inboundStats();
  return stats.find(({ source }) => source === 'mic')?.totalAudioEnergy ?? 0;
});

async function growing(read: () => Promise<number>) {
  const before = await read();
  await expect.poll(read, { timeout: 20_000 }).toBeGreaterThan(before);
}

async function join(page: Page, room: string) {
  await page.goto(`${demoOrigin}/call`);
  await page.locator('#room').fill(room);
  await page.locator('#join').click();
  await expect(page.locator('#status')).toHaveText('joined');
}

test('two people see and hear each other through the Call API, and a dropped connection comes back', async ({ browser }) => {
  const context = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const a = await context.newPage(), b = await context.newPage();
  let drop = () => {};
  const urls: string[] = [];
  await a.routeWebSocket('**/signal', socket => {
    urls.push(socket.url());
    const server = socket.connectToServer();
    drop = () => {
      void server.close({ code: 4008, reason: 'Owned signaling fault' });
      void socket.close({ code: 4008, reason: 'Owned signaling fault' });
    };
  });
  try {
    const room = `call-api-${Date.now()}`;
    await join(a, room);
    await join(b, room);
    for (const page of [a, b]) {
      await expect.poll(() => participantCount(page)).toBe(2);
      await expect.poll(() => other(page)).toEqual({ muted: false, camera: true, screen: false });
      await growing(() => framesOf(page, 'camera', false));
      await growing(() => framesOf(page, 'camera', true));
      await growing(() => audioEnergy(page));
      expect(await page.evaluate(() => window.call.snapshot.error?.message)).toBeUndefined();
    }
    expect(new Set(urls)).toEqual(new Set([`ws://127.0.0.1:${process.env.SERVER_PORT ?? 7880}/signal`]));

    await a.locator('#mute').click();
    await expect(a.locator('#mute')).toHaveText('Unmute');
    await expect.poll(async () => (await other(b))?.muted).toBe(true);

    await a.locator('#screen').click();
    await expect.poll(async () => (await other(b))?.screen).toBe(true);
    await growing(() => framesOf(b, 'screen', false));
    await a.locator('#screen').click();
    await expect(b.locator('video[data-source="screen"]')).toHaveCount(0);

    await a.evaluate(() => {
      window.seen = [];
      window.call.on('statusChanged', ({ status }) => { window.seen.push(status); });
    });
    drop();
    await expect.poll(() => a.evaluate(() => window.seen), { timeout: 20_000 }).toEqual(['reconnecting', 'joined']);
    await expect(a.locator('#mute')).toHaveText('Unmute');
    await expect.poll(() => other(b), { timeout: 20_000 }).toEqual({ muted: true, camera: true, screen: false });
    await growing(() => framesOf(b, 'camera', false));
    await growing(() => framesOf(a, 'camera', false));
    await a.locator('#mute').click();
    await expect.poll(async () => (await other(b))?.muted).toBe(false);
    await growing(() => audioEnergy(b));

    await a.locator('#leave').click();
    await expect(a.locator('#status')).toHaveText('ended');
    await expect(a.locator('video')).toHaveCount(0);
    await expect.poll(() => participantCount(b)).toBe(1);

    await a.locator('#join').click();
    await expect(a.locator('#status')).toHaveText('joined');
    await expect.poll(() => participantCount(b)).toBe(2);
    await growing(() => framesOf(b, 'camera', false));
  } finally {
    await context.close();
  }
});
