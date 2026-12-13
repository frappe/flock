import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildListenInfos, routerCodecs } from '../packages/server/src/execution.js';

test('routerCodecs enables Opus FEC+DTX without audio/red and keeps VP8 first before H264/VP9/AV1', () => {
  const mimeTypes = routerCodecs.map(c => c.mimeType);
  assert.equal(mimeTypes.includes('audio/red'), false);
  const opus = routerCodecs.find(c => c.mimeType === 'audio/opus');
  assert.deepEqual(opus?.parameters, { useinbandfec: 1, usedtx: 1 });
  const videoMimes = routerCodecs.filter(c => c.kind === 'video').map(c => c.mimeType);
  assert.deepEqual(videoMimes, ['video/VP8', 'video/H264', 'video/VP9', 'video/AV1']);
  const h264 = routerCodecs.find(c => c.mimeType === 'video/H264');
  assert.equal(h264?.parameters?.['profile-level-id'], '42e01f');
  assert.equal(h264?.parameters?.['packetization-mode'], 1);
  const vp9 = routerCodecs.find(c => c.mimeType === 'video/VP9');
  assert.equal(vp9?.parameters?.['profile-id'], 0);
});

test('buildListenInfos configures IPv4 UDP+TCP with announcedAddress and respects enableTcp=false', () => {
  const env = { RTC_LISTEN_IP: '0.0.0.0', RTC_ANNOUNCED_IP: '203.0.113.10' };
  const both = buildListenInfos(50000, 1024, 2048, true, env);
  assert.deepEqual(both, [
    { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '203.0.113.10', port: 50000, recvBufferSize: 1024, sendBufferSize: 2048 },
    { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '203.0.113.10', port: 50000 },
  ]);
  const udpOnly = buildListenInfos(50000, 1024, 2048, false, env);
  assert.deepEqual(udpOnly, [
    { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '203.0.113.10', port: 50000, recvBufferSize: 1024, sendBufferSize: 2048 },
  ]);
});

test('buildListenInfos appends IPv6 dual-stack entries when RTC_LISTEN_IP6 is set', () => {
  const dual = buildListenInfos(50001, 1024, 2048, true, {
    RTC_LISTEN_IP: '0.0.0.0',
    RTC_ANNOUNCED_IP: '203.0.113.10',
    RTC_LISTEN_IP6: '::',
    RTC_ANNOUNCED_IP6: '2001:db8::1',
  });
  assert.deepEqual(dual, [
    { protocol: 'udp', ip: '0.0.0.0', announcedAddress: '203.0.113.10', port: 50001, recvBufferSize: 1024, sendBufferSize: 2048 },
    { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: '203.0.113.10', port: 50001 },
    { protocol: 'udp', ip: '::', announcedAddress: '2001:db8::1', port: 50001, recvBufferSize: 1024, sendBufferSize: 2048 },
    { protocol: 'tcp', ip: '::', announcedAddress: '2001:db8::1', port: 50001 },
  ]);
  const noAnnounced6 = buildListenInfos(50002, 512, 512, false, { RTC_LISTEN_IP6: '::1' });
  assert.equal(noAnnounced6.length, 2);
  assert.deepEqual(noAnnounced6[1], { protocol: 'udp', ip: '::1', port: 50002, recvBufferSize: 512, sendBufferSize: 512 });
  assert.equal('announcedAddress' in noAnnounced6[1], false);
});
