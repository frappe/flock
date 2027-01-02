import {expect, test, type Page} from '@playwright/test';

test('25 participants recover decoded audio after six seconds without fresh grants', async ({browser}) => {
  test.skip(process.env.RUN_RECOVERY_STORM !== '1', 'Opt-in whole-room reconnect');
  test.setTimeout(180_000);
  const context = await browser.newContext({permissions: ['microphone']});
  const room = 'reconnect-' + crypto.randomUUID();
  const clients: {page: Page; disconnect: () => void; transports: string[]}[] = [];
  const requests: number[] = [];
  let disconnectedAt = 0;
  try {
    for (let index = 0; index < 25; index++) {
      const page = await context.newPage();
      let disconnect!: () => void;
      await page.route('**/join-token', route => {
        if (disconnectedAt) {
          requests.push(Date.now());
          if (Date.now() - disconnectedAt < 6000) return route.abort();
        }
        return route.continue();
      });
      await page.routeWebSocket('**/signal', socket => {
        const server = socket.connectToServer();
        disconnect = () => {
          const close = {code: 4008, reason: 'rebuild'};
          void server.close(close);
          void socket.close(close);
        };
      });
      await page.goto(`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}?recovery=1`);
      await page.locator('#room').fill(room);
      await page.locator('#subject').fill('peer-' + index);
      await page.locator('#join').click();
      await expect(page.locator('#status')).toHaveText('joined');
      if (index < 2) await page.locator('#mic').click();
      const transports = await page.evaluate(async () =>
        (await (window as any).finch.mediaInventory()).transports.map((t: {id: string}) => t.id));
      clients.push({page, disconnect, transports});
    }
    const energy = (page: Page) => page.evaluate(async () =>
      (await (window as any).finch.inboundStats()).reduce((sum: number, row: {totalAudioEnergy?: number}) =>
        sum + (row.totalAudioEnergy ?? 0), 0));
    await Promise.all(clients.map(({page}) => expect.poll(() => energy(page)).toBeGreaterThan(0)));
    disconnectedAt = Date.now();
    clients.forEach(client => client.disconnect());
    const recoveryTimes = await Promise.all(clients.map(async ({page, transports}, index) => {
      await expect.poll(async () => {
        const inventory = await page.evaluate(() => (window as any).finch.mediaInventory()).catch(() => undefined);
        return inventory?.transports.length > 0 &&
          inventory.transports.every((t: {id: string}) => !transports.includes(t.id)) &&
          inventory.producers.length === (index < 2 ? 1 : 0);
      }, {timeout: 60_000}).toBe(true);
      const before = await energy(page);
      await expect.poll(() => energy(page)).toBeGreaterThan(before);
      return Date.now() - disconnectedAt;
    }));
    const peak = Math.max(...requests.map(start => requests.filter(t => t >= start && t < start + 1000).length));
    console.log('ROOM_RECOVERY', {lastAudioMs: Math.max(...recoveryTimes), requests: requests.length, peak});
  } finally {
    await Promise.allSettled(clients.map(({page}) => page.evaluate(() => (window as any).finch.leave())));
    await context.close();
  }
});

test('going online wakes one pending retry and an expired login ends recovery', async ({page}) => {
  let attempts = 0, rebuilding = false;
  let disconnect!: () => void;
  const third = Promise.withResolvers<void>();
  const fourth = Promise.withResolvers<number>();
  await page.routeWebSocket('**/signal', socket => {
    const server = socket.connectToServer();
    disconnect = () => {
      const close = {code:4008, reason:'rebuild'};
      void server.close(close);
      void socket.close(close);
    };
  });
  await page.route('**/join-token', async route => {
    if (!rebuilding) return route.continue();
    attempts++;
    if (attempts <= 3) {
      await route.abort();
      if (attempts === 3) third.resolve();
      return;
    }
    fourth.resolve(performance.now());
    await route.fulfill({status:401, body:'Login expired'});
  });
  await page.goto(`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}?recovery=1`);
  await page.locator('#room').fill('online-' + crypto.randomUUID());
  await page.locator('#join').click();
  await expect(page.locator('#status')).toHaveText('joined');
  rebuilding = true;
  disconnect();
  await third.promise;
  await page.waitForTimeout(100);
  const onlineAt = performance.now();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  expect((await fourth.promise) - onlineAt).toBeLessThan(700);
  await expect(page.locator('#status')).toContainText('action_denied');
  await page.waitForTimeout(3000);
  expect(attempts).toBe(4);
});
