import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { FlockServerClient, FlockServerError, verifyWebhookSignature } from '@frappe/finch-server';

interface CapturedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  contentType: string | undefined;
  ifNoneMatch: string | undefined;
  body: string;
}

async function startFixtureServer(
  handler: (req: CapturedRequest, rawReq: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
        ifNoneMatch: typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      handler(captured, req, res);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function signWebhook(secret: string, timestamp: string, body: string | Uint8Array): string {
  const bodyBytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
  return createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), bodyBytes]))
    .digest('hex');
}

test('FlockServerClient validates constructor options', () => {
  assert.throws(() => new FlockServerClient({ url: '   ', secret: 'sec' }), FlockServerError);
  assert.throws(() => new FlockServerClient({ url: 'http://127.0.0.1:8000', secret: '  ' }), FlockServerError);
  assert.throws(() => new FlockServerClient({ url: 'http://127.0.0.1:8000', secret: 'sec', timeoutMs: 0 }), FlockServerError);
});

test('FlockServerClient exercises gateway endpoints, headers, encoding, and binary recordings', async t => {
  const seen: CapturedRequest[] = [];
  const mp4Bytes = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
  const fixture = await startFixtureServer((req, _raw, res) => {
    seen.push(req);
    if (req.method === 'GET' && req.url === '/v1/rtp-capabilities') {
      res.setHeader('ETag', '"caps-etag-1"');
      if (req.ifNoneMatch === '"caps-etag-1"') {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ codecs: [{ mimeType: 'audio/opus' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/sessions/ensure') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ project: 'proj-1', room: payload.room, session: 'sess-1', incarnation: 1, status: 'active' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/rooms/ensure') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ project: 'proj-1', room: payload.room, external_id: payload.external_id ?? payload.room, settings: payload.settings ?? {} }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/sessions/end') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        project: 'proj-1',
        room: payload.room,
        session: payload.session,
        incarnation: 1,
        status: 'ending',
        accepted: true,
        reason: 'end_session',
        connections: [],
        assignments: {},
        unassigned: [],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/grants') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        token: 'tok-abc',
        project: 'proj-1',
        room: payload.room,
        session: 'sess-1',
        incarnation: 1,
        protocol: 1,
        lobbyProtocol: 1,
        admission: { status: 'admitted', role: payload.role ?? 'guest' },
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/webhooks') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ configured: Boolean(payload.url), key_id: 'kid-1' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/rooms/manage') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      if (payload.action === 'snapshot') {
        res.end(JSON.stringify({ project: 'proj-1', role: 'host', waiting: [] }));
        return;
      }
      res.end(JSON.stringify({ project: 'proj-1', accepted: true }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/moderation') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        accepted: true,
        project: 'proj-1',
        room: payload.room,
        session: payload.session ?? 'sess-1',
        subject: payload.subject ?? null,
        reason: payload.kind,
        connections: [],
        assignments: {},
        unassigned: [],
      }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/operations/')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'completed', result: { ok: true }, enforcement: null }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/projects/')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ project: 'proj/a', id: 'room 1', participants: 3 }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/recording/artifact') {
      const payload = JSON.parse(req.body);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(mp4Bytes.byteLength));
      res.setHeader('X-Flock-Recording-State', 'completed');
      res.setHeader('X-Flock-Recording-Duration-Ms', '42500');
      if (payload.capture === 'cap-slow') {
        res.write(Buffer.from(mp4Bytes.subarray(0, 4)));
        setTimeout(() => res.end(Buffer.from(mp4Bytes.subarray(4))), 80);
        return;
      }
      res.end(Buffer.from(mp4Bytes));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/transcription/artifact') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        text: 'Transcript\n\n[00:00:00 - 00:00:01] Alice: hello world\n',
        state: 'complete',
        gaps: [],
        segments: [{ source_id: 'src-1', speaker_id: 'alice', speaker_name: 'Alice', text: 'hello world', start_ms: 0, end_ms: 1200 }],
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'not_found', message: 'unknown route' }));
  });
  t.after(() => fixture.close());

  const client = new FlockServerClient({ url: `${fixture.url}/`, secret: 'top-secret' });

  const session = await client.ensureSession({ room: 'standup', caption_title: 'Daily' });
  assert.equal(session.session, 'sess-1');
  assert.equal(seen[0]?.authorization, 'Bearer top-secret');
  assert.equal(seen[0]?.contentType, 'application/json');
  const ensureBody = JSON.parse(seen[0]?.body ?? '{}');
  assert.equal(ensureBody.room, 'standup');
  assert.equal(typeof ensureBody.operation_id, 'string');
  assert.ok(ensureBody.operation_id.length >= 16);

  await client.ensureRoom({ room: 'standup', external_id: 'ext-1', settings: { meeting_type: 'restricted' } });
  assert.equal(typeof JSON.parse(seen[1]?.body ?? '{}').operation_id, 'string');

  await client.endSession({ room: 'standup', session: 'sess-1' });
  assert.equal(typeof JSON.parse(seen[2]?.body ?? '{}').operation_id, 'string');

  const grant = await client.createGrant({
    room: 'standup',
    subject: 'alice',
    role: 'member',
    actions: ['publish_audio', 'subscribe'],
    ttl: 120,
  });
  assert.equal(grant.token, 'tok-abc');
  assert.equal(grant.admission?.role, 'member');

  const hook = await client.configureWebhook({ url: 'https://app.example/flock/hook', secret: 'whsec-1' });
  assert.equal(hook.configured, true);
  assert.equal(hook.key_id, 'kid-1');

  await client.moderate({ kind: 'ban_subject', room: 'standup', subject: 'mallory' });
  assert.equal(typeof JSON.parse(seen[5]?.body ?? '{}').operation_id, 'string');

  const managed = await client.manageRoom({
    room: 'standup',
    session: 'sess-1',
    actor: 'alice',
    action: 'decide',
    decision: 'admit',
    entries: [{ id: 'e1', revision: 'r1' }],
  });
  assert.equal(managed.accepted, true);
  const managedBody = JSON.parse(seen[6]?.body ?? '{}');
  assert.equal(typeof managedBody.operation_id, 'string');
  assert.deepEqual(managedBody.entries, [{ id: 'e1', revision: 'r1' }]);

  const snapshot = await client.manageRoom({ room: 'standup', session: 'sess-1', actor: 'alice', action: 'snapshot' });
  assert.deepEqual(snapshot.waiting, []);
  assert.equal(JSON.parse(seen[7]?.body ?? '{}').operation_id, undefined);

  const op = await client.getOperation('op/123?x=1');
  assert.equal(seen[8]?.url, '/v1/operations/op%2F123%3Fx%3D1');
  assert.equal(op.status, 'completed');

  const room = await client.getRoom('proj/a', 'room 1');
  assert.equal(seen[9]?.url, '/v1/projects/proj%2Fa/rooms/room%201');
  assert.equal(room.id, 'room 1');
  assert.equal(room.participants, 3);

  const caps = await client.rtpCapabilities();
  assert.equal(seen[10]?.authorization, undefined);
  assert.equal(caps.notModified, false);
  assert.equal(caps.etag, '"caps-etag-1"');
  assert.deepEqual(caps.capabilities, { codecs: [{ mimeType: 'audio/opus' }] });

  const caps304 = await client.rtpCapabilities('"caps-etag-1"');
  assert.equal(seen[11]?.authorization, undefined);
  assert.equal(seen[11]?.ifNoneMatch, '"caps-etag-1"');
  assert.equal(caps304.notModified, true);
  assert.equal(caps304.capabilities, null);
  assert.equal(caps304.etag, '"caps-etag-1"');

  const recording = await client.downloadRecording('cap-1');
  assert.equal(recording.contentType, 'video/mp4');
  assert.equal(recording.contentLength, mp4Bytes.byteLength);
  assert.equal(recording.state, 'completed');
  assert.equal(recording.durationMs, 42500);
  assert.deepEqual(await recording.bytes(), mp4Bytes);

  const shortClient = new FlockServerClient({ url: fixture.url, secret: 'top-secret', timeoutMs: 40 });
  const slowRecording = await shortClient.downloadRecording('cap-slow');
  assert.deepEqual(await slowRecording.bytes(), mp4Bytes);

  const transcription = await client.getTranscription('cap-1');
  assert.equal(transcription.state, 'complete');
  assert.equal(transcription.segments[0]?.speaker_id, 'alice');
  assert.equal(transcription.segments[0]?.text, 'hello world');
});

test('FlockServerClient maps HTTP errors and rejects 302 redirects without following', async t => {
  let redirectTargetHits = 0;
  const fixture = await startFixtureServer((req, _raw, res) => {
    if (req.url === '/v1/redirect-target') {
      redirectTargetHits += 1;
      res.statusCode = 200;
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    if (req.url === '/v1/sessions/get') {
      const payload = JSON.parse(req.body);
      if (payload.room === 'err-403') {
        res.statusCode = 403;
        res.end(JSON.stringify({ code: 'action_denied', message: 'Forbidden room' }));
        return;
      }
      if (payload.room === 'err-429') {
        res.statusCode = 429;
        res.end(JSON.stringify({ code: 'rate_limited', message: 'Slow down' }));
        return;
      }
      if (payload.room === 'err-503') {
        res.statusCode = 503;
        res.end(JSON.stringify({ code: 'control_unavailable', message: 'Backend down' }));
        return;
      }
      if (payload.room === 'err-302') {
        res.writeHead(302, { Location: '/v1/redirect-target' });
        res.end();
        return;
      }
      if (payload.room === 'err-html') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.end('<html>bad gateway</html>');
        return;
      }
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ code: 'not_found' }));
  });
  t.after(() => fixture.close());

  const client = new FlockServerClient({ url: fixture.url, secret: 'secret-token' });

  await assert.rejects(
    () => client.getSession({ room: 'err-403' }),
    (err: unknown) =>
      err instanceof FlockServerError &&
      err.code === 'action_denied' &&
      err.status === 403 &&
      err.retryable === false &&
      err.message === 'Forbidden room',
  );

  await assert.rejects(
    () => client.getSession({ room: 'err-429' }),
    (err: unknown) =>
      err instanceof FlockServerError &&
      err.code === 'rate_limited' &&
      err.status === 429 &&
      err.retryable === true,
  );

  await assert.rejects(
    () => client.getSession({ room: 'err-503' }),
    (err: unknown) =>
      err instanceof FlockServerError &&
      err.code === 'control_unavailable' &&
      err.status === 503 &&
      err.retryable === true,
  );

  await assert.rejects(
    () => client.getSession({ room: 'err-302' }),
    (err: unknown) =>
      err instanceof FlockServerError &&
      err.code === 'redirect_refused' &&
      err.status === 302 &&
      err.retryable === false,
  );
  assert.equal(redirectTargetHits, 0);

  await assert.rejects(
    () => client.getSession({ room: 'err-html' }),
    (err: unknown) =>
      err instanceof FlockServerError &&
      err.code === 'control_unavailable' &&
      err.status === 200 &&
      err.retryable === true,
  );
});

test('verifyWebhookSignature validates string/Buffer payloads, secret rotation, timestamps, and headers', () => {
  const now = 1_700_000_000;
  const timestamp = String(now);
  const body = JSON.stringify({ event: 'room_started', room: 'demo' });
  const sig1 = signWebhook('secret-1', timestamp, body);

  const okString = verifyWebhookSignature({
    rawBody: body,
    headers: {
      'X-Flock-Timestamp': timestamp,
      'X-Flock-Signature': sig1,
      'X-Flock-Idempotency-Key': 'evt-1',
      'X-Flock-Key-Id': 'kid-1',
    },
    secret: 'secret-1',
    nowSeconds: now,
  });
  const expectedDigest = createHash('sha256').update(`${timestamp}.${body}`, 'utf8').digest('hex');
  assert.deepEqual(okString, {
    valid: true,
    timestamp: now,
    idempotencyKey: 'evt-1',
    keyId: 'kid-1',
    payloadDigest: expectedDigest,
  });

  const okBuffer = verifyWebhookSignature({
    rawBody: Buffer.from(body, 'utf8'),
    headers: new Headers({
      'x-flock-timestamp': timestamp,
      'x-flock-signature': sig1,
      'x-flock-idempotency-key': 'evt-2',
    }),
    secret: 'secret-1',
    nowSeconds: now + 60,
  });
  assert.deepEqual(okBuffer, {
    valid: true,
    timestamp: now,
    idempotencyKey: 'evt-2',
    keyId: null,
    payloadDigest: expectedDigest,
  });

  const sig2 = signWebhook('secret-2', timestamp, body);
  const okRotated = verifyWebhookSignature({
    rawBody: body,
    headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': sig2 },
    secret: ['secret-1', 'secret-2'],
    nowSeconds: now,
  });
  assert.equal(okRotated.valid, true);

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': String(now - 301), 'x-flock-signature': signWebhook('secret-1', String(now - 301), body) },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: false, reason: 'timestamp_out_of_range' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': String(now + 301), 'x-flock-signature': signWebhook('secret-1', String(now + 301), body) },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: false, reason: 'timestamp_out_of_range' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': 'deadbeef' },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: false, reason: 'invalid_signature' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': 'not-a-number', 'x-flock-signature': sig1 },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: false, reason: 'invalid_timestamp' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: false, reason: 'missing_headers' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': `  ${sig1.toUpperCase()}  ` },
      secret: 'secret-1',
      nowSeconds: now,
    }),
    { valid: true, timestamp: now, idempotencyKey: null, keyId: null, payloadDigest: expectedDigest },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': sig1 },
      secret: 'secret-1',
      maxAgeSeconds: Number.NaN,
      nowSeconds: now,
    }),
    { valid: false, reason: 'timestamp_out_of_range' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': sig1 },
      secret: 'secret-1',
      maxAgeSeconds: -1,
      nowSeconds: now,
    }),
    { valid: false, reason: 'timestamp_out_of_range' },
  );

  assert.deepEqual(
    verifyWebhookSignature({
      rawBody: body,
      headers: { 'x-flock-timestamp': timestamp, 'x-flock-signature': sig1 },
      secret: ['', '   '],
      nowSeconds: now,
    }),
    { valid: false, reason: 'invalid_secret' },
  );
});

test('FlockServerClient rejects insecure remote URLs, control chars, and invalid path segments', async () => {
  assert.throws(() => new FlockServerClient({ url: 'http://flock.example.com', secret: 'secret' }), { code: 'invalid_request' });
  assert.throws(() => new FlockServerClient({ url: 'https://user:pass@flock.example.com', secret: 'secret' }), { code: 'invalid_request' });
  assert.throws(() => new FlockServerClient({ url: 'https://flock.example.com?x=1', secret: 'secret' }), { code: 'invalid_request' });
  assert.throws(() => new FlockServerClient({ url: 'https://flock.example.com', secret: 'bad\r\nheader' }), { code: 'invalid_request' });
  const allowed = new FlockServerClient({ url: 'http://flock.example.com', secret: 'secret', allowInsecureHttp: true });
  await assert.rejects(() => allowed.getOperation('..'), { code: 'invalid_request' });
  await assert.rejects(() => allowed.getOperation('.'), { code: 'invalid_request' });
  await assert.rejects(() => allowed.getRoom('proj\n1', 'room'), { code: 'invalid_request' });

  const fixture = await startFixtureServer((req, _raw, res) => {
    if (req.url === '/v1/recording/artifact') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'video/mp4');
      res.end(Buffer.alloc(64, 7));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  try {
    const client = new FlockServerClient({ url: fixture.url, secret: 'secret' });
    await assert.rejects(() => client.downloadRecording('cap-1', { maxBytes: 16 }), { code: 'response_too_large' });
  } finally {
    await fixture.close();
  }

  const failingStreamClient = new FlockServerClient({
    url: 'http://127.0.0.1:1',
    secret: 'secret',
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('terminated'));
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  await assert.rejects(() => failingStreamClient.getSession({ room: 'r1' }), err => {
    assert.ok(err instanceof FlockServerError);
    assert.equal(err.code, 'control_unavailable');
    assert.equal(err.retryable, true);
    return true;
  });

  const failing4xxClient = new FlockServerClient({
    url: 'http://127.0.0.1:1',
    secret: 'secret',
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError('terminated'));
          },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
  });
  await assert.rejects(() => failing4xxClient.getSession({ room: 'r1' }), err => {
    assert.ok(err instanceof FlockServerError);
    assert.equal(err.code, 'control_unavailable');
    assert.equal(err.retryable, true);
    return true;
  });
});
