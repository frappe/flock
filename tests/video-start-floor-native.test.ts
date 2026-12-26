import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as mediasoup from 'mediasoup';
import { VideoStartFloor } from '../packages/server/src/video-start-floor.js';

test('mediasoup pause, resume and close events move the minimum', async () => {
  const worker = await mediasoup.createWorker({ logLevel: 'error' });
  try {
    const router = await worker.createRouter({ mediaCodecs: [{ kind: 'video', mimeType: 'video/VP8', clockRate: 90_000 }] });
    const ingress = await router.createDirectTransport();
    const receive = await router.createWebRtcTransport({ listenInfos: [{ protocol: 'udp', ip: '127.0.0.1' }] });
    const floor = new VideoStartFloor(receive);
    let minimum = 0;
    const setMinimum = receive.setMinOutgoingBitrate.bind(receive);
    receive.setMinOutgoingBitrate = async bitrate => { minimum = bitrate; await setMinimum(bitrate); };
    const camera = async (ssrc: number) => {
      const producer = await ingress.produce({
        kind: 'video',
        rtpParameters: {
          codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90_000 }],
          encodings: [{ ssrc }, { ssrc: ssrc + 1 }],
        },
      });
      const consumer = await receive.consume({ producerId: producer.id, rtpCapabilities: router.rtpCapabilities, paused: true });
      assert.equal(consumer.type, 'simulcast');
      floor.watch(consumer);
      return { producer, consumer };
    };
    const [first, second] = [await camera(1000), await camera(2000)];
    assert.equal(minimum, 0);

    await first.consumer.resume();
    assert.equal(minimum, 200_000);
    await first.consumer.pause();
    assert.equal(minimum, 0);
    await first.consumer.resume();
    assert.equal(minimum, 200_000);

    const producerPaused = new Promise(resolve => first.consumer.once('producerpause', () => resolve(undefined)));
    await first.producer.pause();
    await producerPaused;
    assert.equal(minimum, 0);
    const producerResumed = new Promise(resolve => first.consumer.once('producerresume', () => resolve(undefined)));
    await first.producer.resume();
    await producerResumed;
    assert.equal(minimum, 200_000);

    await second.consumer.resume();
    first.consumer.close();
    assert.equal(minimum, 200_000);
    second.consumer.close();
    assert.equal(minimum, 0);

    const closing = await camera(3000);
    const resuming = closing.consumer.resume().catch(() => {});
    closing.consumer.close();
    await resuming;
    assert.equal(minimum, 0);
  } finally {
    worker.close();
  }
});
