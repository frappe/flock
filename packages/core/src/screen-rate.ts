import type {types} from 'mediasoup-client';
import {unrefTimer} from './timers.js';

const STEPS = [10, 15, 20, 30] as const;
const TOP = STEPS.length - 1;
const TOP_CHECK_MS = 250;
const CHECK_MS = 500;
const SEND_DELAY = {high: 0.05, clear: 0.015};
const RESENT = {high: 0.15, clear: 0.05};
const MOVING_FPS = 5;
const NEXT_STEP_MS = 2000;
const FIRST_RETRY_MS = 3000;
const LONGEST_RETRY_MS = 60_000;
const SETTLED_MS = 20_000;
const TRIAL_MS = 3000;
const DRAIN_MS = 1000;

type Sample = {packets: number; congestion: number; frames: number; limits: typeof SEND_DELAY};

class ScreenRate {
  private step: number = TOP;
  private climbing = false;
  private sinceChangeMs = 0;
  private clearMs = 0;
  private waitMs = FIRST_RETRY_MS;
  private retryMs = FIRST_RETRY_MS;
  private previous?: Sample;

  get fps() { return STEPS[this.step]; }
  get checkMs() { return this.step === TOP || this.climbing ? TOP_CHECK_MS : CHECK_MS; }

  next(sample: Sample, elapsedMs: number): number {
    const previous = this.previous;
    this.previous = sample;
    this.sinceChangeMs += elapsedMs;
    if (this.sinceChangeMs > TRIAL_MS) this.climbing = false;
    const packets = previous ? sample.packets - previous.packets : 0;
    if (!previous || packets <= 0) return this.fps;
    const congestion = (sample.congestion - previous.congestion) / packets;
    const moving = 1000 * (sample.frames - previous.frames) / elapsedMs >= MOVING_FPS;
    if (congestion > sample.limits.clear) this.clearMs = 0;
    else if (moving) this.clearMs += elapsedMs;
    if (congestion > sample.limits.high && this.step > 0 && (this.climbing || this.step === TOP || this.sinceChangeMs > DRAIN_MS)) {
      return this.climbing ? STEPS[this.step - 1] : STEPS[0];
    }
    if (this.step === TOP) {
      if (this.clearMs >= SETTLED_MS) this.retryMs = FIRST_RETRY_MS;
      return this.fps;
    }
    return this.clearMs >= this.waitMs ? STEPS[this.step + 1] : this.fps;
  }

  applied(fps: number) {
    const step = STEPS.findIndex(value => value === fps);
    if (step < 0 || step === this.step) return;
    if (step > this.step) {
      this.climbing = true;
      this.waitMs = NEXT_STEP_MS;
    } else {
      if (this.climbing) this.retryMs = Math.min(this.retryMs * 2, LONGEST_RETRY_MS);
      this.climbing = false;
      this.waitMs = this.retryMs;
    }
    this.step = step;
    this.sinceChangeMs = 0;
    this.clearMs = 0;
  }
}

async function read(sender: RTCRtpSender): Promise<Sample | 'unsupported' | undefined> {
  let total: Sample | undefined;
  for (const stat of (await sender.getStats()).values()) {
    if (stat.type !== 'outbound-rtp') continue;
    const reportsDelay = typeof stat.totalPacketSendDelay === 'number';
    const congestion = reportsDelay ? stat.totalPacketSendDelay : stat.retransmittedPacketsSent;
    if (typeof congestion !== 'number') return 'unsupported';
    total ??= {packets: 0, congestion: 0, frames: 0, limits: reportsDelay ? SEND_DELAY : RESENT};
    total.packets += stat.packetsSent ?? 0;
    total.congestion += congestion;
    total.frames = Math.max(total.frames, stat.framesEncoded ?? 0);
  }
  return total;
}

async function limit(sender: RTCRtpSender, fps: number): Promise<void> {
  const parameters = sender.getParameters();
  for (const encoding of parameters.encodings) encoding.maxFramerate = fps;
  await sender.setParameters(parameters);
}

export async function adaptScreenRate(producer: types.Producer, exclusive: (run: () => Promise<void>) => Promise<void>, now = () => performance.now()): Promise<void> {
  const rate = new ScreenRate();
  let checkedAt = now();
  while (!producer.closed) {
    await new Promise<void>(resolve => { unrefTimer(setTimeout(resolve, rate.checkMs)); });
    const sender = producer.rtpSender;
    if (producer.closed || !sender) return;
    const sample = await read(sender).catch(() => undefined);
    const at = now(), elapsedMs = at - checkedAt;
    checkedAt = at;
    if (!sample) continue;
    const fps = sample === 'unsupported' ? STEPS[0] : rate.next(sample, elapsedMs);
    if (fps === rate.fps) continue;
    await exclusive(async () => {
      if (producer.closed || producer.rtpSender !== sender) return;
      await limit(sender, fps);
      rate.applied(fps);
    }).catch(() => {});
    if (sample === 'unsupported' && rate.fps === STEPS[0]) return;
  }
}
