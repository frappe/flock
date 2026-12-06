import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {describe,test} from 'node:test';
import * as mediasoup from 'mediasoup';

const scenarios = [
  // Native inactivity takes 1,500 ms and the single scheduled PLI retry
  // follows 1,000 ms after the first request.
  {name: 'an established simulcast Consumer falls back before the first Sender Report', drops: 0, budget: 2000},
  {name: 'simulcast fallback retries a lost base-layer keyframe request', drops: 1, budget: 3000},
  {name: 'simulcast fallback can resume on an unsolicited keyframe after its scheduled retry is lost', drops: 2, budget: 4250},
];

describe('simulcast fallback',{concurrency:3},()=>{
for (const {name, drops, budget} of scenarios) test(name, async () => {
  const worker = await mediasoup.createWorker();
  let timer: NodeJS.Timeout | undefined;
  try {
    const codec = {mimeType: 'video/VP8', clockRate: 90_000};
    const router = await worker.createRouter({mediaCodecs: [{kind: 'video', ...codec}]});
    const input = await router.createDirectTransport();
    const output = await router.createDirectTransport();
    const baseSsrc = 12345;
    const highSsrc = 12346;
    const payloadType = 101;
    const highTimestamp = 3_200_000_000;
    const producer = await input.produce({kind: 'video', rtpParameters: {
      codecs: [{...codec, payloadType, rtcpFeedback: [{type: 'nack', parameter: 'pli'}]}],
      encodings: [baseSsrc, highSsrc].map(ssrc => ({ssrc, scalabilityMode: 'L1T1'})),
    }});
    const rtpCapabilities = {
      codecs: router.rtpCapabilities.codecs!.filter(c => c.mimeType === codec.mimeType)
        .map(c => ({...c, rtcpFeedback: []})),
      headerExtensions: [],
    };
    const consumer = await output.consume({producerId: producer.id, rtpCapabilities,
      preferredLayers: {spatialLayer: 1}});

    const keyframes = new Set([baseSsrc, highSsrc]);
    let droppedRequestsRemaining = 0;
    input.on('rtcp', packet => {
      if (packet[1] === 206 && (packet[0] & 31) === 1) {
        const ssrc = packet.readUInt32BE(8);
        if (droppedRequestsRemaining > 0 && ssrc === baseSsrc) {
          droppedRequestsRemaining--;
          console.log('PLI_DROPPED', Math.round(performance.now()), ssrc);
          return;
        }
        keyframes.add(ssrc);
        console.log('PLI', Math.round(performance.now()), ssrc);
      }
    });
    const arrivals: {at: number; timestamp: number; sequence: number; base: boolean}[] = [];
    consumer.on('rtp', packet => arrivals.push({
      at: performance.now(), timestamp: packet.readUInt32BE(4), sequence: packet.readUInt16BE(2), base: packet[packet.length - 1] === 0,
    }));
    consumer.on('layerschange', layer => console.log('LAYERS', Math.round(performance.now()), layer));

    let frame = 0;
    let sendHigh = true;
    let sendBase = false;
    timer = setInterval(() => {
      frame++;
      const send = (ssrc: number, timestampOffset: number) => {
        const packet = Buffer.alloc(120);
        packet[0] = 0x80;
        packet[1] = 0x80 | payloadType;
        packet.writeUInt16BE(frame, 2);
        packet.writeUInt32BE(timestampOffset + frame * 1800, 4);
        packet.writeUInt32BE(ssrc, 8);
        packet[12] = 0x10;
        const keyframe = keyframes.delete(ssrc);
        packet[13] = keyframe ? 0 : 1;
        packet[packet.length - 1] = ssrc === baseSsrc ? 0 : 1;
        if (keyframe) console.log('KEYFRAME', Math.round(performance.now()), ssrc, frame);
        producer.send(packet);
      };
      if (sendHigh) send(highSsrc, highTimestamp);
      if (sendBase) send(baseSsrc, 100_000);
      // No Sender Reports during the observation. The two RTP clocks start
      // at different offsets, as they do on the Firefox sender.
    }, 20);

    await delay(100);
    assert.equal(consumer.currentLayers?.spatialLayer, 1);
    assert(arrivals.length > 0);
    assert.equal(arrivals[0].timestamp, highTimestamp + 1800, 'Forward the first keyframe on a fresh RTP clock');

    // Add a sibling after the affected Consumer has established its upper
    // RTP clock. A fresh Consumer can select the now-live base clock directly.
    sendBase = true;
    await delay(60);
    const sibling = await output.consume({producerId: producer.id, rtpCapabilities,
      preferredLayers: {spatialLayer: 0}});
    let siblingPackets = 0;
    sibling.on('rtp', () => siblingPackets++);
    await delay(100);
    assert.equal(sibling.currentLayers?.spatialLayer, 0);
    assert(siblingPackets > 0);
    const siblingBefore = siblingPackets;
    droppedRequestsRemaining = drops;
    sendHigh = false;
    if (drops === 2) {
      // Wait beyond the initial request, its scheduled retry, and one further
      // retry interval. A fresh base keyframe still allows this Consumer to
      // resume without any extra autonomous retries.
      await delay(3750);
      assert.equal(droppedRequestsRemaining, 0, 'Dropped the initial PLI and its scheduled retry');
      assert(!arrivals.some(packet => packet.base), 'No extra PLI recovered the base layer');
      keyframes.add(baseSsrc);
      await delay(250);
    } else {
      await delay(budget);
      assert.equal(droppedRequestsRemaining, 0, 'Injected the requested PLI loss');
    }
    const after = arrivals.find(packet => packet.base);
    const before = arrivals.findLast(packet => !packet.base && (!after || packet.at < after.at))!;
    console.log('FALLBACK_PROOF', JSON.stringify({before, after, siblingEgress: siblingPackets - siblingBefore,
      currentLayers: consumer.currentLayers, paused: consumer.paused}));
    assert(siblingPackets - siblingBefore > 5, 'Sibling kept forwarding the live base encoding');
    assert(after, 'The Consumer should forward the base encoding within its fallback budget');
    assert(after.at - before.at <= budget);
    assert.equal(consumer.currentLayers?.spatialLayer, 0);
    const sequenceAdvance = (after.sequence - before.sequence) & 0xffff;
    assert(sequenceAdvance === 1 || sequenceAdvance === 2);
    assert(after.timestamp > before.timestamp && after.timestamp - before.timestamp <= budget * 90);
  } finally {
    clearInterval(timer);
    worker.close();
  }
});
});
