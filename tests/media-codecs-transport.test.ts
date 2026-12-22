import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildListenInfos, routerCodecs } from '../packages/server/src/execution.js';
import { etagMatches } from '../packages/server/src/backend-routes.js';

test('routerCodecs enables Opus FEC+DTX+ptime=40 without audio/red and keeps VP8 first before H264/VP9/AV1', () => {
  assert.equal(routerCodecs.some(c => c.mimeType === 'audio/red'), false);
  assert.deepEqual(routerCodecs.find(c => c.mimeType === 'audio/opus')?.parameters, { useinbandfec: 1, usedtx: 1, ptime: 40 });
  assert.deepEqual(routerCodecs.filter(c => c.kind === 'video').map(c => c.mimeType), ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1']);
  assert.equal(routerCodecs.find(c => c.mimeType === 'video/H264')?.parameters?.['profile-level-id'], '42e01f');
  assert.equal(routerCodecs.find(c => c.mimeType === 'video/VP9')?.parameters?.['profile-id'], 0);
});

test('buildListenInfos configures UDP+TCP buffers, IPv6 dual-stack, and rejects missing RTC_ANNOUNCED_IP6', () => {
  const env = { RTC_LISTEN_IP: '0.0.0.0', RTC_ANNOUNCED_IP: '203.0.113.10' };
  const entry = (protocol: 'udp' | 'tcp', ip: string, announcedAddress: string, port: number) =>
    ({ protocol, ip, announcedAddress, port, recvBufferSize: 1024, sendBufferSize: 2048 });
  assert.deepEqual(buildListenInfos(50000, 1024, 2048, true, env), [entry('udp', '0.0.0.0', '203.0.113.10', 50000), entry('tcp', '0.0.0.0', '203.0.113.10', 50000)]);
  assert.deepEqual(buildListenInfos(50000, 1024, 2048, false, env), [entry('udp', '0.0.0.0', '203.0.113.10', 50000)]);
  assert.deepEqual(
    buildListenInfos(50001, 1024, 2048, true, { ...env, RTC_LISTEN_IP6: '::', RTC_ANNOUNCED_IP6: '2001:db8::1' }),
    [entry('udp', '0.0.0.0', '203.0.113.10', 50001), entry('tcp', '0.0.0.0', '203.0.113.10', 50001), entry('udp', '::', '2001:db8::1', 50001), entry('tcp', '::', '2001:db8::1', 50001)],
  );
  assert.throws(() => buildListenInfos(50002, 512, 512, false, { RTC_LISTEN_IP6: '::' }), /RTC_ANNOUNCED_IP6/);
});

test('etagMatches handles exact, weak, comma-separated, and wildcard If-None-Match headers', () => {
  const etag = '"abc123"';
  for (const hit of [etag, `W/${etag}`, `"other", W/${etag}`, ['"x"', etag], '*']) assert.equal(etagMatches(hit, etag), true);
  for (const miss of [undefined, '', '"other"', 'W/"other"']) assert.equal(etagMatches(miss, etag), false);
});
