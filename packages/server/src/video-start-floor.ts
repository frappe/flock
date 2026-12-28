import {scheduleOnce} from './timers.js';
import type { Consumer, WebRtcTransport } from 'mediasoup/types';

const floorBitrate = 200_000;
const settleMs = 1000;
const deadlineMs = 10_000;

const systemClock = {
  schedule(delay: number, run: () => void) {
    const timer = scheduleOnce(run, delay).unref();
    return () => clearTimeout(timer);
  },
};

type Start = { flowing: boolean; pending: boolean; cancelDeadline?: () => void };

export class VideoStartFloor {
  private readonly active = new Map<string, Start>();
  private held = false;
  private cancelSettle?: () => void;

  constructor(private readonly transport: WebRtcTransport, private readonly clock = systemClock) {
    transport.observer.once('close', () => {
      for (const start of this.active.values()) start.cancelDeadline?.();
      this.active.clear();
      this.cancelSettle?.();
    });
  }

  watch(consumer: Consumer) {
    if (consumer.type !== 'simulcast' && consumer.type !== 'svc') return;
    consumer.observer.on('resume', () => {
      if (consumer.closed) return;
      const flowing = Boolean(consumer.currentLayers);
      this.active.set(consumer.id, { flowing, pending: !flowing });
      this.update();
    });
    consumer.on('layerschange', layers => {
      const start = this.active.get(consumer.id);
      if (!start) return;
      start.flowing = Boolean(layers);
      if (start.flowing && !this.held) this.finish(start);
      this.update();
    });
    const remove = () => {
      this.active.get(consumer.id)?.cancelDeadline?.();
      this.active.delete(consumer.id);
      this.update();
    };
    consumer.observer.on('pause', remove);
    consumer.observer.once('close', remove);
  }

  private update() {
    if (this.transport.closed) return;
    const starts = [...this.active.values()];
    if (starts.some(start => start.flowing)) {
      if (this.held) this.cancelSettle ??= this.clock.schedule(settleMs, () => this.settled());
      return;
    }
    this.cancelSettle?.();
    this.cancelSettle = undefined;
    const pending = starts.filter(start => start.pending);
    for (const start of pending) {
      start.cancelDeadline ??= this.clock.schedule(deadlineMs, () => {
        this.finish(start);
        this.update();
      });
    }
    this.hold(pending.length > 0);
  }

  private settled() {
    this.cancelSettle = undefined;
    for (const start of this.active.values()) if (start.flowing) this.finish(start);
    this.hold(false);
  }

  private finish(start: Start) {
    start.pending = false;
    start.cancelDeadline?.();
  }

  private hold(held: boolean) {
    if (held === this.held) return;
    this.held = held;
    this.apply(held ? floorBitrate : 0);
  }

  private apply(bitrate: number) {
    this.transport.setMinOutgoingBitrate(bitrate).catch(() => {
      if (!this.transport.closed) console.warn('Video start floor change failed', this.transport.id);
    });
  }
}
