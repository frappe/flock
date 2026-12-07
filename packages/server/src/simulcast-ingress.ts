import type { Producer } from 'mediasoup/types';

const silenceMs = 300;
const sampleMs = 75;
const liveMs = sampleMs * 2;

type Clock = {
  now(): number;
  schedule(delay: number, run: () => void): () => void;
};
type Layer = {
  packets: number;
  last: number;
  liveSince: number;
  score: number;
  fallback?: number;
  restoreAfter: number;
};

export class SimulcastIngress {
  private readonly layers: Layer[];
  private readonly encodingLayers = new Map<number | string, number>();
  private readonly listeners = new Set<() => void>();
  private cancel?: () => void;
  private sampling = false;
  private warned = false;

  constructor(private readonly producer: Producer, private readonly clock: Clock,
    private readonly settleMs: number, private readonly cooldownMs: number) {
    this.layers = producer.rtpParameters.encodings!.map(({ ssrc, rid }, layer) => {
      if (ssrc !== undefined) this.encodingLayers.set(ssrc, layer);
      if (rid !== undefined) this.encodingLayers.set(rid, layer);
      return { packets: 0, last: -Infinity, liveSince: Infinity, score: 0, restoreAfter: 0 };
    });
  }

  fallback(layer: number) { return this.layers[layer]?.fallback; }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.cancel?.();
        this.cancel = undefined;
        for (const layer of this.layers) {
          Object.assign(layer, { packets: 0, last: -Infinity, liveSince: Infinity, score: 0, fallback: undefined, restoreAfter: 0 });
        }
      }
    };
  }

  private schedule() {
    if (this.cancel || this.sampling || this.producer.closed || !this.listeners.size) return;
    this.cancel = this.clock.schedule(sampleMs, () => {
      this.cancel = undefined;
      void this.sample();
    });
  }

  private async sample() {
    this.sampling = true;
    try {
      if (this.producer.closed || this.producer.paused) return;
      const stats = await this.producer.getStats();
      this.warned = false;
      if (this.producer.closed || this.producer.paused || !this.listeners.size) return;
      const now = this.clock.now();
      for (const stat of stats) {
        const index = this.encodingLayers.get(stat.ssrc) ?? (stat.rid && this.encodingLayers.get(stat.rid));
        if (typeof index !== 'number') continue;
        const layer = this.layers[index];
        const packets = stat.packetCount - stat.packetsRepaired;
        if (packets > layer.packets) {
          if (now - layer.last > liveMs) layer.liveSince = now;
          layer.last = now;
        }
        layer.packets = packets;
        layer.score = stat.score;
      }

      let changed = false;
      let lower: number | undefined;
      for (const [index, layer] of this.layers.entries()) {
        const previous = layer.fallback;
        const fresh = layer.score > 0 && now - layer.last <= liveMs;
        if (previous !== undefined && fresh && now >= layer.restoreAfter && now - layer.liveSince >= this.settleMs) {
          layer.fallback = undefined;
        } else if (lower !== undefined) {
          if (previous !== undefined && !this.isLive(previous, now)) {
            layer.fallback = Math.min(previous, lower);
          } else if (previous === undefined && Number.isFinite(layer.last) && now - layer.last >= silenceMs) {
            layer.fallback = lower;
            layer.restoreAfter = now + this.cooldownMs;
          }
        }
        if (fresh && layer.fallback === undefined) lower = index;
        changed ||= previous !== layer.fallback;
      }
      if (changed) for (const listener of this.listeners) listener();
    } catch (error) {
      if (!this.producer.closed && !this.warned) {
        this.warned = true;
        console.warn('Simulcast ingress stats failed', this.producer.id, error);
      }
    } finally {
      this.sampling = false;
      this.schedule();
    }
  }

  private isLive(index: number, now: number) {
    const layer = this.layers[index];
    return layer.score > 0 && layer.fallback === undefined && now - layer.last <= liveMs;
  }
}
