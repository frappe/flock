import {scheduleOnce} from './timers.js';
import type { Consumer, ConsumerLayers, Producer, WebRtcTransport } from 'mediasoup/types';
import { SimulcastIngress } from './simulcast-ingress.js';

export function needsLayerRecovery(version: string): boolean {
  return /^3\.34\.[1-9]\d*(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version);
}

const settleMs = 450;
const coldStartMs = 80;
const cooldownMs = 1000;
export const videoKeyFrameDelayMs = 330;

const systemClock = {
  now: () => performance.now(),
  schedule(delay: number, run: () => void) {
    const timer = scheduleOnce(run, delay).unref();
    return () => clearTimeout(timer);
  },
};

type Observation = {
  canForward: () => boolean;
  scores?: readonly number[];
  forwarded: boolean;
  cold: boolean;
  upshift?: number;
  idle?: IdleCandidate;
  fallback?: {
    ingress: SimulcastIngress;
    demand: ConsumerLayers;
    suspendedLayer?: number;
    applied?: ConsumerLayers;
    writing?: Promise<void>;
    dirty?: boolean;
  };
};

type IdleCandidate = { due: number; followUp: boolean };

type Candidate = {
  consumer: Consumer;
  observation: Observation;
  idle?: IdleCandidate;
  upper?: { layer: number; due: number };
};

function upperLayer(scores: readonly number[], current: number, preferred: number, previous?: readonly number[]) {
  for (let layer = Math.min(preferred, scores.length - 1); layer > current; layer--) {
    if (scores[layer] > 0 && !(previous && previous[layer] > 0)) return layer;
  }
  return -1;
}

export class VideoAllocation {
  private readonly observations = new Map<string, Observation>();
  private readonly pending = new Map<string, Candidate>();
  private timer?: { due: number; cancel: () => void };
  private inFlight = false;
  private disabled = false;
  private nextCheck = 0;

  static create(transport: WebRtcTransport, enabled: boolean, clock = systemClock) {
    return enabled ? new VideoAllocation(transport, clock) : undefined;
  }

  static watchFirefoxCamera(producer: Producer, firefox: boolean, clock = systemClock) {
    if (firefox && producer.type === 'simulcast' && producer.kind === 'video' &&
      producer.appData.source === 'camera' && (producer.rtpParameters.encodings?.length ?? 0) > 1) {
      return new SimulcastIngress(producer, clock, settleMs, cooldownMs);
    }
  }

  private constructor(private readonly transport: WebRtcTransport, private readonly clock: typeof systemClock) {
    transport.observer.once('close', () => {
      this.disabled = true;
      this.pending.clear();
      this.observations.clear();
      this.schedule();
    });
  }

  register(consumer: Consumer, canForward: () => boolean, ingress?: SimulcastIngress) {
    if (consumer.closed || (consumer.type !== 'simulcast' && consumer.type !== 'svc')) return;

    const observation: Observation = {
      canForward, forwarded: false,
      cold: consumer.type === 'svc' || !consumer.score.producerScores.some(score => score > 0),
    };
    this.observations.set(consumer.id, observation);
    const demand = consumer.preferredLayers;
    if (ingress && demand && consumer.type === 'simulcast') {
      observation.fallback = { ingress, demand, applied: demand };
    }
    const dispatch = () => this.dispatchFallback(consumer, observation);
    consumer.on('score', () => this.scoreChanged(consumer, observation));
    consumer.on('layerschange', layers => {
      if (!layers || !observation.scores) return;
      if (observation.fallback) dispatch();
      observation.forwarded = true;
      observation.idle = undefined;
      if (observation.upshift !== undefined && layers.spatialLayer >= observation.upshift) {
        observation.upshift = undefined;
      }
      const pending = this.pending.get(consumer.id);
      if (!pending) return;
      pending.idle = undefined;
      if (pending.upper && layers.spatialLayer >= pending.upper.layer) pending.upper = undefined;
      this.prune(pending);
    });
    if (observation.fallback) {
      const unsubscribe = observation.fallback.ingress.subscribe(dispatch);
      consumer.observer.once('close', unsubscribe);
      consumer.on('producerresume', dispatch);
      consumer.observer.on('resume', dispatch);
    }
    consumer.observer.once('close', () => {
      this.observations.delete(consumer.id);
      this.drop(consumer.id);
    });
  }

  ready(consumer: Consumer) {
    const observation = this.observations.get(consumer.id);
    if (!observation || observation.scores) return;
    observation.scores = consumer.score.producerScores;
    observation.forwarded = Boolean(consumer.currentLayers);
    const preferred = consumer.preferredLayers?.spatialLayer;
    if (consumer.type === 'simulcast' && preferred !== undefined) {
      this.trackUpshift(consumer, observation, preferred);
    }
    if (observation.cold && !observation.forwarded &&
      this.eligible(consumer, observation) && observation.scores.some(score => score > 0)) {
      this.enqueueIdle(consumer, observation, { due: this.clock.now() + coldStartMs, followUp: false });
    }
    if (observation.fallback) this.dispatchFallback(consumer, observation);
  }

  async setPreference(consumer: Consumer, layers: ConsumerLayers) {
    const observation = this.observations.get(consumer.id);
    if (observation?.fallback) {
      observation.fallback.demand = layers;
      return this.applyPreference(consumer, observation, true);
    }
    const previous = consumer.preferredLayers?.spatialLayer;
    await consumer.setPreferredLayers(layers);
    this.preferenceChanged(consumer, previous);
  }

  private dispatchFallback(consumer: Consumer, observation: Observation) {
    if (!observation.scores || !this.eligible(consumer, observation)) return;
    void this.applyPreference(consumer, observation).catch(() => {
      if (!consumer.closed) console.warn('Simulcast fallback preference failed', consumer.id);
    });
  }

  private async applyPreference(consumer: Consumer, observation: Observation, explicit = false) {
    const state = observation.fallback!;
    while (state.writing) {
      if (!explicit) {
        state.dirty = true;
        return;
      }
      await state.writing.catch(() => {});
    }
    if (consumer.closed || (!explicit && !this.eligible(consumer, observation))) return;

    const current = consumer.currentLayers?.spatialLayer;
    const suspendedLayer = state.suspendedLayer;
    const affected = suspendedLayer ?? current;
    const lower = affected === undefined ? undefined : state.ingress.fallback(affected);
    const wasSuspended = suspendedLayer !== undefined;
    const capped = lower !== undefined;
    if (!explicit && !capped && !wasSuspended) return;

    const target = lower !== undefined && state.demand.spatialLayer > lower ?
      { ...state.demand, spatialLayer: lower } : state.demand;
    const nextSuspendedLayer = capped ? affected : undefined;
    if (state.applied?.spatialLayer === target.spatialLayer && state.applied.temporalLayer === target.temporalLayer) {
      state.suspendedLayer = nextSuspendedLayer;
      return;
    }
    if (capped) state.suspendedLayer = nextSuspendedLayer;
    if (capped || wasSuspended) {
      observation.upshift = undefined;
      observation.idle = undefined;
      this.drop(consumer.id);
    }

    const previous = consumer.preferredLayers?.spatialLayer;
    const writing = consumer.setPreferredLayers(target);
    state.writing = writing;
    try {
      await writing;
      state.applied = target;
      state.suspendedLayer = nextSuspendedLayer;
      if (!capped && !wasSuspended) this.preferenceChanged(consumer, previous);
    } catch (error) {
      state.suspendedLayer = suspendedLayer;
      throw error;
    } finally {
      state.writing = undefined;
      if (state.dirty) {
        state.dirty = false;
        this.dispatchFallback(consumer, observation);
      }
    }
  }

  preferenceChanged(consumer: Consumer, previous: number | undefined) {
    const observation = this.observations.get(consumer.id);
    const preferred = consumer.preferredLayers?.spatialLayer;
    if (consumer.type !== 'simulcast' || !observation?.scores || preferred === previous) return;

    observation.upshift = undefined;
    const pending = this.pending.get(consumer.id);
    if (pending?.upper) {
      pending.upper = undefined;
      this.prune(pending);
    }
    if (preferred !== undefined && previous !== undefined && preferred > previous) {
      this.trackUpshift(consumer, observation, preferred);
    }
  }

  private trackUpshift(consumer: Consumer, observation: Observation, preferred: number) {
    const current = consumer.currentLayers?.spatialLayer ?? 0;
    if (preferred <= current || !this.eligible(consumer, observation)) return;

    observation.upshift = preferred;
    const upper = upperLayer(consumer.score.producerScores, current, preferred);
    if (upper !== -1) this.enqueue(consumer, observation, upper);
  }

  private scoreChanged(consumer: Consumer, observation: Observation) {
    const previous = observation.scores;
    const scores = consumer.score.producerScores;
    if (!scores.some(score => score > 0)) observation.cold = true;
    if (!previous) return;
    observation.scores = scores;
    if (!this.eligible(consumer, observation) || observation.fallback?.suspendedLayer !== undefined ||
      !scores.some(score => score > 0)) {
      observation.idle = undefined;
      this.drop(consumer.id);
      return;
    }

    const current = consumer.currentLayers?.spatialLayer ?? -1;
    if (current === -1 && !previous.some(score => score > 0) && (observation.forwarded || observation.cold)) {
      this.enqueueIdle(consumer, observation, {
        due: this.clock.now() + (observation.forwarded ? settleMs : coldStartMs),
        followUp: false,
      });
    }

    const preferred = observation.upshift;
    if (preferred === undefined) return;
    const pending = this.pending.get(consumer.id);
    if (pending?.upper && !(scores[pending.upper.layer] > 0)) {
      pending.upper = undefined;
      this.prune(pending);
    }

    const upper = upperLayer(scores, Math.max(0, current), preferred, previous);
    if (upper > (pending?.upper?.layer ?? -1)) this.enqueue(consumer, observation, upper);
  }

  private eligible(consumer: Consumer, observation: Observation) {
    return !this.disabled && !this.transport.closed && !consumer.closed &&
      !consumer.paused && !consumer.producerPaused && observation.canForward();
  }

  private enqueue(consumer: Consumer, observation: Observation, upper: number) {
    const pending = this.pending.get(consumer.id) ?? { consumer, observation };
    pending.upper = { layer: upper, due: this.clock.now() + settleMs };
    this.pending.set(consumer.id, pending);
    this.schedule();
  }

  private enqueueIdle(consumer: Consumer, observation: Observation, idle: IdleCandidate) {
    const pending = this.pending.get(consumer.id) ?? { consumer, observation };
    observation.idle = pending.idle = idle;
    this.pending.set(consumer.id, pending);
    this.schedule();
  }

  private prune(pending: Candidate) {
    if (!pending.idle && !pending.upper) this.pending.delete(pending.consumer.id);
    this.schedule();
  }

  private drop(id: string) {
    if (this.pending.delete(id)) this.schedule();
  }

  private schedule() {
    if (this.disabled || this.inFlight || !this.pending.size) {
      this.timer?.cancel();
      this.timer = undefined;
      return;
    }

    let due = Infinity;
    for (const { idle, upper } of this.pending.values()) {
      due = Math.min(due, idle?.due ?? Infinity, upper?.due ?? Infinity);
    }
    due = Math.max(due, this.nextCheck);
    if (this.timer?.due === due) return;
    this.timer?.cancel();
    this.timer = {
      due,
      cancel: this.clock.schedule(Math.ceil(due - this.clock.now()), () => {
        this.timer = undefined;
        void this.check();
      }),
    };
  }

  private async check() {
    const now = this.clock.now();
    let trigger: Consumer | undefined;
    const recovering: Candidate[] = [];
    for (const [id, pending] of this.pending) {
      const { consumer, observation, upper, idle } = pending;
      const idleMatured = idle !== undefined && idle.due <= now;
      const upperMatured = upper !== undefined && upper.due <= now;
      if (idleMatured) pending.idle = undefined;
      if (upperMatured) pending.upper = undefined;
      if (!pending.idle && !pending.upper) this.pending.delete(id);
      if (!idleMatured && !upperMatured) continue;

      const eligible = this.eligible(consumer, observation);
      const needsIdleRecheck = idleMatured && eligible && this.needsIdleRecheck(consumer);
      if (idleMatured) {
        if (needsIdleRecheck && !idle.followUp) recovering.push({ consumer, observation, idle });
        else observation.idle = undefined;
      }

      if (trigger || !eligible) continue;
      const current = consumer.currentLayers?.spatialLayer ?? -1;
      const upshifting = upperMatured && observation.upshift === consumer.preferredLayers?.spatialLayer &&
        current < upper.layer && consumer.score.producerScores[upper.layer] > 0;
      if (needsIdleRecheck || upshifting) trigger = consumer;
    }

    if (trigger) {
      await this.reallocate(trigger);
      for (const { consumer, observation, idle } of recovering) {
        if (observation.idle !== idle) continue;
        if (this.eligible(consumer, observation) && this.needsIdleRecheck(consumer)) {
          this.enqueueIdle(consumer, observation, { due: now + cooldownMs, followUp: true });
        } else {
          observation.idle = undefined;
        }
      }
    }
    this.schedule();
  }

  private needsIdleRecheck(consumer: Consumer) {
    return !consumer.currentLayers && consumer.score.producerScores.some(score => score > 0);
  }

  private async reallocate(consumer: Consumer) {
    this.inFlight = true;
    const priority = consumer.priority;
    try {
      await consumer.setPriority(priority === 255 ? 254 : priority + 1);
    } catch {
      if (!this.transport.closed && !consumer.closed) {
        console.warn('Video allocation priority change failed', this.transport.id, consumer.id);
      }
    } finally {
      if (!this.transport.closed && !consumer.closed) {
        try {
          await consumer.setPriority(priority);
        } catch {
          if (!this.transport.closed && !consumer.closed) {
            this.disabled = true;
            this.pending.clear();
            console.warn('Video allocation priority restore failed', this.transport.id, consumer.id);
          }
        }
      }
      this.nextCheck = this.clock.now() + cooldownMs;
      this.inFlight = false;
    }
  }
}
