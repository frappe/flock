import type { Consumer, WebRtcTransport } from 'mediasoup/types';

const floorBitrate = 600_000;
const settleMs = 2000;
const deadlineMs = 10_000;

const systemClock = {
  schedule(delay: number, run: () => void) {
    const timer = setTimeout(run, delay).unref();
    return () => clearTimeout(timer);
  },
};

export class VideoStartFloor {
  private readonly flowing = new Set<string>();
  private cancelDeadline?: () => void;
  private cancelSettle?: () => void;

  constructor(private readonly transport: WebRtcTransport, private readonly clock = systemClock) {
    transport.observer.once('close', () => this.cancel());
  }

  watch(consumer: Consumer) {
    if (consumer.type !== 'simulcast' && consumer.type !== 'svc') return;
    consumer.observer.on('resume', () => this.raise());
    consumer.on('layerschange', layers => {
      if (layers) this.flowing.add(consumer.id);
      else this.flowing.delete(consumer.id);
      this.flowChanged();
    });
    consumer.observer.once('close', () => {
      this.flowing.delete(consumer.id);
      this.flowChanged();
    });
  }

  private raise() {
    if (this.transport.closed || this.cancelDeadline || this.flowing.size) return;
    this.cancelDeadline = this.clock.schedule(deadlineMs, () => this.release());
    this.apply(floorBitrate);
  }

  private flowChanged() {
    if (!this.cancelDeadline) return;
    if (!this.flowing.size) {
      this.cancelSettle?.();
      this.cancelSettle = undefined;
    } else {
      this.cancelSettle ??= this.clock.schedule(settleMs, () => this.release());
    }
  }

  private release() {
    this.cancel();
    this.apply(0);
  }

  private cancel() {
    this.cancelDeadline?.();
    this.cancelSettle?.();
    this.cancelDeadline = this.cancelSettle = undefined;
  }

  private apply(bitrate: number) {
    this.transport.setMinOutgoingBitrate(bitrate).catch(() => {
      if (!this.transport.closed) console.warn('Video start floor change failed', this.transport.id);
    });
  }
}
