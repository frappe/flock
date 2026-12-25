import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createServer, request} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WebSocket, WebSocketServer} from 'ws';
import {fingerprintText as clientFingerprint} from '../packages/core/src/caps-fingerprint.js';
import {capabilitiesUnlessKnown, fingerprintText} from '../packages/server/src/caps-fingerprint.js';
import {acceptsGzip} from '../packages/server/src/http-encoding.js';
import {decodeRawData} from '../packages/server/src/ws-data.js';
import {carriesSecret, compressFrame, signalDeflate} from '../packages/server/src/signal-compression.js';

test('every browser offer is either accepted or declined, never refused', async () => {
  const server = createServer(), wss = new WebSocketServer({noServer: true});
  server.on('upgrade', (incoming, socket, head) => {
    wss.options.perMessageDeflate = signalDeflate(incoming.headers['sec-websocket-extensions']);
    wss.handleUpgrade(incoming, socket, head, ws => ws.on('message', raw => ws.send(decodeRawData(raw))));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  // SAFETY: a TCP listener always reports an AddressInfo.
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const offers: [offer: string | undefined, answer: string | undefined][] = [
    ['permessage-deflate; client_max_window_bits', 'permessage-deflate; client_max_window_bits=12; client_no_context_takeover; server_max_window_bits=12'],
    ['permessage-deflate', 'permessage-deflate; client_no_context_takeover; server_max_window_bits=12'],
    ['permessage-deflate; client_max_window_bits=10', 'permessage-deflate; client_max_window_bits=10; client_no_context_takeover; server_max_window_bits=12'],
    ['permessage-deflate; server_max_window_bits=12, permessage-deflate; server_max_window_bits=9; client_max_window_bits', undefined],
    ['permessage-deflate; server_max_window_bits=15; client_max_window_bits=10, permessage-deflate; client_max_window_bits', 'permessage-deflate; server_max_window_bits=12; client_max_window_bits=10; client_no_context_takeover'],
    ...['foo=bar', 'client_max_window_bits=16', 'server_max_window_bits', 'server_no_context_takeover=1', 'client_max_window_bits; client_max_window_bits', '=', ''].map((parameter): [string, undefined] => [`permessage-deflate; ${parameter}`, undefined]),
    ['permessage-deflate;\u00a0client_max_window_bits', undefined],
    ['x-other', undefined],
    ['permessage-deflate; server_max_window_bits=9; client_max_window_bits', undefined],
    [undefined, undefined],
  ];
  try {
    for (const [offer, answer] of offers) {
      const upgrade = request(url.replace('ws:', 'http:'), {headers: {
        connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'),
        ...(offer && {'sec-websocket-extensions': offer}),
      }});
      upgrade.end();
      const [response, socket] = await once(upgrade, 'upgrade');
      assert.equal(response.statusCode, 101);
      const answered = response.headers['sec-websocket-extensions'];
      assert.deepEqual(answered?.split('; ').sort(), answer?.split('; ').sort(), offer);
      socket.destroy();
    }
    const client = new WebSocket(url);
    await once(client, 'open');
    const text = 'repeated words '.repeat(40);
    client.send(text);
    assert.equal(decodeRawData((await once(client, 'message'))[0]), text);
  } finally {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.close();
  }
});

test('compression can be switched off and skips tiny frames and secret replies', () => {
  assert.equal(signalDeflate('permessage-deflate', '0'), false);
  assert.ok(signalDeflate('permessage-deflate', undefined));
  assert.ok(signalDeflate('permessage-deflate', '1'));
  assert.equal(compressFrame('{"id":1,"result":{}}'), false);
  assert.equal(compressFrame('x'.repeat(200)), true);
  for (const method of ['join', 'renew', 'createTransport', 'restartIce', 'enterLobby', 'resumeSignal']) assert.equal(carriesSecret(method), true, method);
  assert.equal(carriesSecret('mediaEvidence'), false);
  assert.equal(carriesSecret(undefined), false);
});

test('both sides fingerprint capabilities alike and only an exact match omits them', () => {
  const capabilities = {codecs: [{mimeType: 'audio/opus', kind: 'audio' as const, clockRate: 48000, preferredPayloadType: 100}]};
  const text = JSON.stringify(capabilities);
  assert.equal(clientFingerprint(text), fingerprintText(text));
  assert.notEqual(clientFingerprint(text), clientFingerprint(text.replace('48000', '48001')));
  assert.equal(capabilitiesUnlessKnown(capabilities, clientFingerprint(text)), undefined);
  assert.equal(capabilitiesUnlessKnown(capabilities, undefined), capabilities);
  assert.equal(capabilitiesUnlessKnown(capabilities, 'stale'), capabilities);
});

test('gzip is offered only by a coding with a positive weight', () => {
  for (const header of ['gzip', 'deflate, GZIP;q=0.5', '*', 'br;q=1, gzip ; q=1']) assert.equal(acceptsGzip(header), true, header);
  for (const header of [undefined, null, '', 'gzip;q=0', 'gzip;q=0, *', '*;q=0', 'identity', 'x-gzip']) assert.equal(acceptsGzip(header), false, String(header));
});
