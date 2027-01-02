import {expect, test, type Page} from '@playwright/test';

async function roster(page: Page) {
  return page.evaluate(async () => {
    const rows: {subject: string; connection: string}[] = [];
    for await (const batch of (window as any).finch.participants()) rows.push(...batch);
    return rows;
  });
}

async function expectDecodedAudio(page: Page) {
  const remote = page.locator('#remote audio');
  await expect(remote).toHaveCount(1);
  const audible = await remote.evaluate(async element => {
    const context = new AudioContext();
    try {
      const stream = (element as HTMLAudioElement).srcObject as MediaStream;
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      source.connect(analyser);
      await context.resume();
      const samples = new Float32Array(analyser.fftSize);
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        analyser.getFloatTimeDomainData(samples);
        if (samples.some(value => Math.abs(value) > 0.005)) return true;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      return false;
    } finally {
      await context.close();
    }
  });
  expect(audible, 'remote microphone produced decoded audio').toBe(true);
}

for (const action of ['disconnect', 'leave'] as const) {
  test(`${action} after fresh admission commits with its join reply held`, async ({page, context}) => {
    const peer = await context.newPage();
    const room = 'join-reply-' + crypto.randomUUID();
    let grants = 0;
    page.on('request', req => { if (req.url().endsWith('/join-token')) grants++; });
    await page.addInitScript(() => {
      let joins = 0;
      const NativeSocket = WebSocket;
      window.WebSocket = class extends NativeSocket {
        private heldRequestId?: number;

        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          (window as any).dropSignal = (code: number) => this.close(code, 'test disconnect');
          this.addEventListener('message', event => {
            const reply = JSON.parse(event.data);
            if (this.heldRequestId === undefined || reply.id !== this.heldRequestId || !reply.result?.connection) return;
            this.heldRequestId = undefined;
            event.stopImmediatePropagation();
            (window as any).heldConnection = reply.result.connection;
            (window as any).releaseJoin = () => this.dispatchEvent(new MessageEvent('message', {data: event.data}));
          });
        }

        override send(data: Parameters<WebSocket['send']>[0]) {
          if (typeof data === 'string') {
            const request = JSON.parse(data);
            if (request.method === 'join' && ++joins === 2) this.heldRequestId = request.id;
          }
          super.send(data);
        }
      };
    });

    try {
      for (const [p, subject] of [[peer,'stable'], [page,'returning']] as const) {
        await p.goto(`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}?recovery=1`);
        await p.locator('#room').fill(room);
        await p.locator('#subject').fill(subject);
        await p.locator('#join').click();
        await expect(p.locator('#status')).toHaveText('joined');
        await p.evaluate(() => {
          const context = new AudioContext();
          const tone = context.createOscillator();
          const output = context.createMediaStreamDestination();
          tone.connect(output);
          tone.start();
          navigator.mediaDevices.getUserMedia = async () => {
            await context.resume();
            return output.stream.clone();
          };
        });
        await p.locator('#mic').click();
      }
      await Promise.all([expectDecodedAudio(page), expectDecodedAudio(peer)]);
      await page.evaluate(() => (window as any).dropSignal(4008));
      await expect.poll(() => page.evaluate(() => (window as any).heldConnection)).toBeTruthy();
      const held = await page.evaluate(() => (window as any).heldConnection);
      await expect.poll(async () => (await roster(peer)).some(row => row.connection === held)).toBe(true);

      if (action === 'leave') {
        await page.locator('#leave').click();
        await expect.poll(() => page.evaluate(() => (window as any).finch.state)).toBe('closed');
      } else {
        await page.evaluate(() => (window as any).dropSignal(4010));
        await expect.poll(() => grants).toBe(3);
      }
      await page.evaluate(() => (window as any).releaseJoin());
      await expect.poll(async () => (await roster(peer)).some(row => row.connection === held)).toBe(false);

      if (action === 'disconnect') {
        for (const p of [peer, page]) {
          await expect.poll(async () => (await roster(p)).map(row => row.subject).sort()).toEqual(['returning','stable']);
          await expect.poll(() => p.evaluate(async () =>
            (await (window as any).finch.mediaInventory()).producers.map((r: {kind: string}) => r.kind))).toEqual(['audio']);
          await expectDecodedAudio(p);
        }
      } else {
        await expect.poll(async () => (await roster(peer)).map(row => row.subject)).toEqual(['stable']);
        await expect(peer.locator('#remote audio')).toHaveCount(0);
        await page.waitForTimeout(5500);
        expect(await page.evaluate(() => [(window as any).finch.state, !!(window as any).finch.localTracks().mic])).toEqual(['closed', false]);
        expect(grants).toBe(2);
      }
    } finally {
      await Promise.allSettled([peer, page].map(p => p.evaluate(() => (window as any).finch.leave())));
    }
  });
}
