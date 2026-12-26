import {demoOrigin, turnUdpUrl} from './stack-urls';
import {expect, test, type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {freePort, freeRtcBase} from './free-ports';
import {useTurnEnv} from './turn-env';

type Caps = {codecs?: Array<{kind?: string; mimeType?: string; preferredPayloadType?: number; parameters?: {apt?: number}}>};
const filterVp8Only = (caps?: Caps) => !caps?.codecs ? caps : (() => {
  const vp8 = new Set(caps.codecs.filter(c => c.kind === 'video' && c.mimeType?.toLowerCase() === 'video/vp8').map(c => c.preferredPayloadType));
  return {...caps, codecs: caps.codecs.filter(c => c.kind !== 'video' || c.mimeType?.toLowerCase() === 'video/vp8' || (c.mimeType?.toLowerCase() === 'video/rtx' && vp8.has(c.parameters?.apt)))};
})();
const expectDecoded = (page: Page, producerId: string | undefined) => expect.poll(async () => (await page.evaluate(() => (window as any).finch.inboundStats())).some((s: any) => s.producerId === producerId && s.kind === 'video' && s.framesDecoded > 0), {timeout: 10_000}).toBe(true);

test('auto negotiates VP9 L3T3_KEY between Chromium peers and downgrades live to VP8 for a VP8-only receiver', async ({browser}) => {
  test.skip(browser.browserType().name() !== 'chromium', 'VP9 SVC auto policy targets Chromium');
  const restoreTurn = useTurnEnv(turnUdpUrl), {start} = await import('../../packages/server/dist/index.js'), port = await freePort();
  let app: Awaited<ReturnType<typeof start>>;
  try { app = await start({port, rtcPort: await freeRtcBase(1), workerCount: 1, testParticipantLimit: 4}); } catch (error) { restoreTurn(); throw error; }
  const secret = JSON.parse(readFileSync('.dev/data/backend-alpha.json', 'utf8')).secret;
  const context = await browser.newContext({permissions: ['camera', 'microphone']});
  try {
    const join = async (page: Page, url: string, room: string, subject: string) => {
      await page.route('**/config', r => r.fulfill({json: {signaling: `ws://127.0.0.1:${port}/signal`}}));
      await page.route('**/join-token', async r => {
        const res = await fetch(`http://127.0.0.1:${port}/v1/grants`, {method: 'POST', headers: {authorization: `Bearer ${secret}`}, body: r.request().postData()});
        await r.fulfill({status: res.status, contentType: 'application/json', body: await res.text()});
      });
      await page.goto(url); await page.locator('#room').fill(room); await page.locator('#subject').fill(subject);
      await page.locator('#join').click(); await expect(page.locator('#status')).toHaveText('joined');
    };
    const [peerA, peerB] = await Promise.all([context.newPage(), context.newPage()]);
    await peerA.addInitScript(() => {
      const w = window as any; w.__gumCalls = 0;
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (...args) => (w.__gumCalls++, orig(...args));
    });
    const room = 'codec-neg-' + Date.now();
    await join(peerA, demoOrigin, room, 'sender');
    await join(peerB, demoOrigin, room, 'receiver-vp9');
    await peerA.locator('#camera').click();
    const readCam = () => peerA.evaluate(() => {
      const p = (window as any).finch.publications.get('camera');
      if (!p) return null;
      const codec = (p.rtpParameters?.codecs ?? []).find((c: any) => /^video\//i.test(c.mimeType) && !/^video\/(rtx|red|ulpfec)$/i.test(c.mimeType));
      return {id: p.id as string, mimeType: codec?.mimeType as string | undefined, encodings: (p.rtpParameters?.encodings ?? []).map((e: any) => ({scalabilityMode: e.scalabilityMode})), trackId: p.track?.id as string | undefined, gumCalls: (window as any).__gumCalls as number};
    });
    await expect.poll(async () => (await readCam())?.mimeType).toMatch(/^video\/vp9$/i);
    const vp9 = await readCam();
    expect([vp9?.encodings, vp9?.gumCalls]).toEqual([[{scalabilityMode: 'L3T3_KEY'}], 1]);
    await expectDecoded(peerB, vp9?.id);
    const peerC = await context.newPage();
    await peerC.routeWebSocket('**/signal', socket => {
      const server = socket.connectToServer();
      let decodable: Caps | undefined;
      socket.onMessage(raw => {
        const msg = JSON.parse(String(raw));
        if (msg.method === 'consume' && !msg.data.rtpCapabilities) { msg.data.rtpCapabilities = decodable; server.send(JSON.stringify(msg)); return; }
        if (msg.method === 'setReceiveCapabilities' && msg.data?.rtpCapabilities) { decodable = msg.data.rtpCapabilities; msg.data.rtpCapabilities = filterVp8Only(msg.data.rtpCapabilities); server.send(JSON.stringify(msg)); return; }
        server.send(raw);
      });
      server.onMessage(raw => socket.send(raw));
    });
    await join(peerC, `${demoOrigin}?videoCodec=vp8`, room, 'receiver-vp8');
    await expect.poll(async () => (await readCam())?.mimeType, {timeout: 10_000}).toMatch(/^video\/vp8$/i);
    const vp8 = await readCam();
    expect([vp8?.id !== vp9?.id, vp8?.trackId === vp9?.trackId, vp8?.gumCalls, vp8?.encodings.length]).toEqual([true, true, 1, 3]);
    await expectDecoded(peerC, vp8?.id);
  } finally { await context.close(); await app.close(); restoreTurn(); }
});
