import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { deliverWebhooks, isBlockedWebhookIp, postWebhook, type WebhookEvent } from '../packages/server/src/webhooks.js';

const makeEvent = (url: string, id = 'evt-1'): WebhookEvent => ({ id, token: 'tok-1', url, headers: { 'content-type': 'application/json', 'x-flock-idempotency-key': id }, body: JSON.stringify({ id, type: 'room_started' }) });

test('isBlockedWebhookIp enforces always-blocked and private ranges', () => {
  for (const ip of ['0.0.0.0', '0.1.2.3', '010.0.0.1', '169.254.169.254', 'fd00:ec2::254', '224.0.0.1', '255.255.255.255', '::', 'fe80::1', 'fec0::1', 'ff02::1', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:0:169.254.169.254', '::ffff:0:a9fe:a9fe', '64:ff9b::169.254.169.254', '64:ff9b::a9fe:a9fe', '64:ff9b:1::169.254.169.254', '2002:a9fe:a9fe::', '::a9fe:a9fe', '2001:0:4136:e378:8000:63bf:5601:5601', 'not-an-ip'])
    assert.deepEqual([isBlockedWebhookIp(ip, false), isBlockedWebhookIp(ip, true)], [true, true], ip);
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.10', '100.64.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '::1', 'fc00::1', 'fd12:3456::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0:127.0.0.1', '::ffff:0:7f00:1', '64:ff9b::127.0.0.1', '64:ff9b:1::8.8.8.8', '2002:7f00:1::', '::7f00:1', '100::1', '2001:db8::1', '2001:10::1', '2001:20::1'])
    assert.deepEqual([isBlockedWebhookIp(ip, false), isBlockedWebhookIp(ip, true)], [true, false], ip);
  for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:0:8.8.8.8', '64:ff9b::8.8.8.8', '2002:0808:0808::1'])
    assert.deepEqual([isBlockedWebhookIp(ip, false), isBlockedWebhookIp(ip, true)], [false, false], ip);
});

test('postWebhook blocks SSRF targets, rejects redirects, and delivers when allowed', async t => {
  const received: Array<{ url: string; body: string; key: string | undefined }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      received.push({ url: req.url ?? '', body: Buffer.concat(chunks).toString('utf8'), key: typeof req.headers['x-flock-idempotency-key'] === 'string' ? req.headers['x-flock-idempotency-key'] : undefined });
      if (req.url === '/redirect') { res.writeHead(302, { location: '/ok' }); res.end(); return; }
      res.writeHead(200); res.end('ok');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise<void>(r => server.close(() => r())));
  const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`;
  const prevAllow = process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE;
  delete process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE;
  try {
    assert.equal(await postWebhook(makeEvent(`${base}/ok`), { timeoutMs: 500 }), false);
  } finally {
    if (prevAllow !== undefined) process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE = prevAllow;
  }
  assert.equal(await postWebhook(makeEvent('http://169.254.169.254/latest/meta-data/'), { allowPrivate: true, timeoutMs: 500 }), false);
  assert.equal(await postWebhook(makeEvent(`${base}/ok`), { allowPrivate: false, timeoutMs: 500 }), false);
  assert.equal(await postWebhook(makeEvent(`http://user:pass@127.0.0.1:${port}/ok`), { allowPrivate: true, timeoutMs: 500 }), false);
  assert.equal(received.length, 0);
  assert.equal(await postWebhook(makeEvent(`${base}/ok`, 'evt-ok'), { allowPrivate: true, timeoutMs: 1000 }), true);
  assert.deepEqual([received.length, received[0]?.key, JSON.parse(received[0]?.body ?? '{}').id], [1, 'evt-ok', 'evt-ok']);
  assert.equal(await postWebhook(makeEvent(`${base}/redirect`, 'evt-redir'), { allowPrivate: true, timeoutMs: 1000 }), false);
  assert.equal(received.length, 2);
  const started = performance.now();
  assert.equal(await postWebhook(makeEvent('http://slow.example/hook', 'evt-dns-timeout'), { allowPrivate: false, timeoutMs: 80, resolve: () => new Promise(() => {}) }), false);
  assert.ok(performance.now() - started < 500);
  assert.equal(await postWebhook(makeEvent('http://mixed.example/hook', 'evt-mixed'), { allowPrivate: false, timeoutMs: 500, resolve: async () => [{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }] }), false);
  assert.equal(await postWebhook(makeEvent(`http://dual.example:${port}/ok`, 'evt-dual'), { allowPrivate: true, timeoutMs: 1000, resolve: async () => [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }] }), true);
  assert.equal(received.length, 3);
});

test('deliverWebhooks throttles housekeeping to ~1 Hz and backs off when idle', async t => {
  const server = createServer((_req, res) => { res.writeHead(200); res.end(); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); t.after(() => new Promise<void>(r => server.close(() => r())));
  const webhookUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/hook`;
  const claims: Array<{ housekeeping: boolean; at: number }> = [], acks: Array<{ id: string; ok: boolean }> = [];
  let pending = [makeEvent(webhookUrl, 'evt-busy')];
  const store = {
    async call<T = unknown>(method: string, body: unknown): Promise<T> {
      const rec = typeof body === 'object' && body !== null ? body : {};
      if (method === 'webhook-claim') { claims.push({ housekeeping: 'housekeeping' in rec && rec.housekeeping === true, at: Date.now() }); const events = pending; pending = []; return { events } as T; }
      if (method === 'webhook-ack') { acks.push({ id: 'id' in rec && typeof rec.id === 'string' ? rec.id : '', ok: 'ok' in rec && rec.ok === true }); return { accepted: true } as T; }
      throw new Error(`unexpected method ${method}`);
    },
  };
  const prevAllow = process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE;
  process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE = '1';
  const stop = deliverWebhooks(store, { busyMs: 20, idleMs: 200, housekeepingMs: 250 });
  try { await new Promise(r => setTimeout(r, 680)); } finally {
    await stop();
    if (prevAllow === undefined) delete process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE;
    else process.env.FLOCK_WEBHOOK_ALLOW_PRIVATE = prevAllow;
  }
  assert.deepEqual(acks, [{ id: 'evt-busy', ok: true }]);
  assert.ok(claims.length >= 3, `expected >= 3 claims, got ${claims.length}`);
  assert.deepEqual([claims[0]?.housekeeping, claims[1]?.housekeeping], [true, false]);
  assert.ok((claims[2]!.at - claims[1]!.at) > (claims[1]!.at - claims[0]!.at));
  const hk = claims.filter(c => c.housekeeping); assert.ok(hk.length >= 2 && hk[1]!.at - hk[0]!.at >= 200);
});
