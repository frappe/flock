import type {types} from 'mediasoup-client';
const CHECK_MS = 1000;
const PULSE_MS = 300;
const MAX_CHECKS = 20;
const REDUCED = 0.9;
const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
async function bandwidthLimited(sender: RTCRtpSender): Promise<boolean> {
  for (const stat of (await sender.getStats()).values()) {
    if (stat.type === 'outbound-rtp' && stat.active !== false && stat.qualityLimitationReason === 'bandwidth') return true;
  }
  return false;
}
async function scaleTopBitrate(sender: RTCRtpSender, expected: number | undefined, next: (bitrate: number) => number): Promise<number | undefined> {
  const parameters = sender.getParameters();
  const top = parameters.encodings.filter(encoding => encoding.active !== false).at(-1);
  if (!top?.maxBitrate || (expected !== undefined && top.maxBitrate !== expected)) return undefined;
  top.maxBitrate = next(top.maxBitrate);
  await sender.setParameters(parameters);
  return top.maxBitrate;
}
async function pulse(sender: RTCRtpSender): Promise<void> {
  let original = 0;
  const reduced = await scaleTopBitrate(sender, undefined, bitrate => { original = bitrate; return Math.round(bitrate * REDUCED); });
  if (reduced === undefined) return;
  await wait(PULSE_MS);
  await scaleTopBitrate(sender, reduced, () => original);
}
export async function probeUplink(producer: types.Producer, exclusive: (run: () => Promise<void>) => Promise<void>): Promise<void> {
  for (let check = 0; check < MAX_CHECKS; check++) {
    await wait(CHECK_MS);
    const sender = producer.rtpSender;
    if (producer.closed || !sender) return;
    if (producer.paused) continue;
    try { if (await bandwidthLimited(sender)) await exclusive(() => pulse(sender)); } catch {}
  }
}
