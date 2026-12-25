import type { Consumer, WebRtcTransport } from 'mediasoup/types';

const floorBitrate = 200_000;
const settleMs = 1000;
const deadlineMs = 10_000;

const systemClock = {
  schedule(delay: number, run: () => void) {
    const timer = setTimeout(run, delay).unref();
    return () => clearTimeout(timer);
  },
};

export class VideoStartFloor {
  private readonly active = new Map<string, 'waiting' | 'flowing' | 'stopped'>();
  private cancelDeadline?: () => void;
  private cancelSettle?: () => void;

  constructor(private readonly transport: WebRtcTransport, private readonly clock = systemClock) {
    transport.observer.once('close', () => {
      this.active.clear();
      this.cancel();
    });
  }

  watch(consumer: Consumer) {
    if (consumer.type !== 'simulcast' && consumer.type !== 'svc') return;
    consumer.observer.on('resume', () => {
      this.active.set(consumer.id, consumer.currentLayers ? 'flowing' : 'waiting');
      if (this.cancelDeadline && !this.has('flowing')) this.startDeadline();
      this.update();
    });
    consumer.on('layerschange', layers => {
      if (!this.active.has(consumer.id)) return;
      this.active.set(consumer.id, layers ? 'flowing' : 'stopped');
      this.update();
    });
    const remove = () => {
      this.active.delete(consumer.id);
      this.update();
    };
    consumer.observer.on('pause', remove);
    consumer.observer.once('close', remove);
  }

  private has(state: 'waiting' | 'flowing') {
    return [...this.active.values()].includes(state);
  }

  private update() {
    if (this.transport.closed) return;
    const flowing = this.has('flowing');
    if (!this.cancelDeadline) {
      if (flowing || !this.has('waiting')) return;
      this.startDeadline();
      this.apply(floorBitrate);
    } else if (!this.active.size) {
      this.release();
    } else if (flowing) {
      this.cancelSettle ??= this.clock.schedule(settleMs, () => this.release());
    } else {
      this.cancelSettle?.();
      this.cancelSettle = undefined;
    }
  }

  private startDeadline() {
    this.cancelDeadline?.();
    this.cancelDeadline = this.clock.schedule(deadlineMs, () => {
      for (const [id, state] of this.active) if (state === 'waiting') this.active.set(id, 'stopped');
      this.release();
    });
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
