import {FALLBACK_VIDEO_CODECS, fallbackVideoCodecs} from './codecs.js';
import type {ReceiverDemand} from './demand.js';
import type {SharedStageSnapshot} from './stage.js';

export type TrackedPeer = {
  grant: {actions: readonly string[]};
  demand: ReceiverDemand;
  receiveVideoCodecs?: ReadonlySet<string>;
  codecNegotiation?: boolean;
};

export type CameraWindow<P> = {ids: string[]; owners: Set<P>};

type PeerTrackingState = {
  subscribed: boolean;
  defaultSub: boolean;
  explicit?: Map<string, number>;
  pins?: string[];
  codecs?: ReadonlySet<string>;
};

const FALLBACK_CODEC_SET: ReadonlySet<string> = new Set(FALLBACK_VIDEO_CODECS);

export function defaultCameraWindow<P>(
  videos: ReadonlyMap<string, P>,
  stage: SharedStageSnapshot,
  maxVisibleCameras: number,
  isLiveCamera: (id: string, owner: P) => boolean,
  skipPeer?: P,
): CameraWindow<P> {
  const ids: string[] = [];
  const owners = new Set<P>();
  if (stage.active) {
    for (const id of stage.members) {
      const owner = videos.get(id);
      if (!owner || owner === skipPeer || !isLiveCamera(id, owner)) continue;
      ids.push(id);
      owners.add(owner);
      if (ids.length >= maxVisibleCameras) break;
    }
    return {ids, owners};
  }
  for (const [id, owner] of videos) {
    if (owner === skipPeer || !isLiveCamera(id, owner)) continue;
    ids.push(id);
    owners.add(owner);
    if (ids.length >= maxVisibleCameras) break;
  }
  return {ids, owners};
}

export class RoomTracking<P extends TrackedPeer> {
  readonly subscribers = new Set<P>();
  readonly defaultSubscribers = new Set<P>();
  readonly videoExplicitDemand = new Map<string, [number, number, number]>();
  readonly pinCounts = new Map<string, number>();
  private readonly codecSupport = new Map<string, number>();
  private codecConstrainedCount = 0;
  private readonly peerState = new Map<P, PeerTrackingState>();
  private readonly recorderCodecs = new Map<symbol, ReadonlySet<string>>();

  constructor(
    private readonly routerVideo: readonly string[],
    private readonly isLive: (peer: P) => boolean,
  ) {}

  private adjustCodecCounts(set: ReadonlySet<string> | undefined, delta: 1 | -1): void {
    if (!set) return;
    this.codecConstrainedCount += delta;
    for (const codec of this.routerVideo) {
      if (!set.has(codec)) continue;
      const next = (this.codecSupport.get(codec) ?? 0) + delta;
      if (next > 0) this.codecSupport.set(codec, next);
      else this.codecSupport.delete(codec);
    }
  }

  private adjustExplicitLayer(producerId: string, layer: number, delta: 1 | -1): void {
    let counts = this.videoExplicitDemand.get(producerId);
    if (!counts) {
      if (delta < 0) return;
      counts = [0, 0, 0];
      this.videoExplicitDemand.set(producerId, counts);
    }
    const next = (counts[layer] ?? 0) + delta;
    counts[layer] = next > 0 ? next : 0;
    if (delta < 0 && counts[0] === 0 && counts[1] === 0 && counts[2] === 0) {
      this.videoExplicitDemand.delete(producerId);
    }
  }

  private syncExplicit(state: PeerTrackingState, peer: P, canSub: boolean): void {
    if (state.explicit) {
      for (const [pid, layer] of state.explicit) this.adjustExplicitLayer(pid, layer, -1);
      state.explicit = undefined;
    }
    if (!canSub) return;
    const explicit = peer.demand.explicit();
    if (!explicit || explicit.size === 0) return;
    const snapshot = new Map<string, number>();
    for (const [pid, req] of explicit) {
      snapshot.set(pid, req.spatialLayer);
      this.adjustExplicitLayer(pid, req.spatialLayer, 1);
    }
    state.explicit = snapshot;
  }

  private syncPins(state: PeerTrackingState, peer: P, live: boolean): void {
    if (state.pins) {
      for (const pid of state.pins) {
        const next = (this.pinCounts.get(pid) ?? 0) - 1;
        if (next > 0) this.pinCounts.set(pid, next);
        else this.pinCounts.delete(pid);
      }
      state.pins = undefined;
    }
    if (!live) return;
    const pins = peer.demand.pins();
    if (pins.length === 0) return;
    const tracked: string[] = [];
    for (const pin of pins) {
      tracked.push(pin.producerId);
      this.pinCounts.set(pin.producerId, (this.pinCounts.get(pin.producerId) ?? 0) + 1);
    }
    state.pins = tracked;
  }

  private explicitLayerFor(producerId: string, owner: P): number | undefined {
    const counts = this.videoExplicitDemand.get(producerId);
    if (!counts) return undefined;
    const ownLayer = this.peerState.get(owner)?.explicit?.get(producerId);
    for (let layer = 2; layer >= 0; layer--) {
      if ((counts[layer] ?? 0) - (ownLayer === layer ? 1 : 0) > 0) return layer;
    }
    return undefined;
  }

  syncRecorder(recorderId: symbol, codecs: ReadonlySet<string> | undefined, active: boolean): void {
    const prev = this.recorderCodecs.get(recorderId);
    const next = active ? codecs : undefined;
    if (prev === next) return;
    this.adjustCodecCounts(prev, -1);
    this.adjustCodecCounts(next, 1);
    if (next) this.recorderCodecs.set(recorderId, next);
    else this.recorderCodecs.delete(recorderId);
  }

  syncPeer(peer: P): void {
    const live = this.isLive(peer);
    const existing = this.peerState.get(peer);
    if (!live && !existing) return;
    const state: PeerTrackingState = existing ?? {subscribed: false, defaultSub: false};
    const canSub = live && peer.grant.actions.includes('subscribe');
    if (state.subscribed !== canSub) {
      if (canSub) this.subscribers.add(peer); else this.subscribers.delete(peer);
      state.subscribed = canSub;
    }
    const isDefault = canSub && peer.demand.revision === 0;
    if (state.defaultSub !== isDefault) {
      if (isDefault) this.defaultSubscribers.add(peer); else this.defaultSubscribers.delete(peer);
      state.defaultSub = isDefault;
    }
    const nextCodecs = canSub
      ? (peer.receiveVideoCodecs ?? (!peer.codecNegotiation ? FALLBACK_CODEC_SET : undefined))
      : undefined;
    if (state.codecs !== nextCodecs) {
      this.adjustCodecCounts(state.codecs, -1);
      this.adjustCodecCounts(nextCodecs, 1);
      state.codecs = nextCodecs;
    }
    this.syncExplicit(state, peer, canSub);
    this.syncPins(state, peer, live);
    if (live) this.peerState.set(peer, state);
    else this.peerState.delete(peer);
  }

  isSubscribed(peer: P): boolean {
    return this.subscribers.has(peer);
  }

  hasPins(peer: P): boolean {
    return Boolean(this.peerState.get(peer)?.pins?.length);
  }

  videoCodecs(): string[] {
    const next: string[] = [];
    const need = this.codecConstrainedCount;
    for (const codec of this.routerVideo) {
      if ((this.codecSupport.get(codec) ?? 0) === need) next.push(codec);
    }
    return next.length > 0 ? next : fallbackVideoCodecs(this.routerVideo);
  }

  defaultDemandedVideos(
    videos: ReadonlyMap<string, P>,
    stage: SharedStageSnapshot,
    maxVisibleCameras: number,
    isLiveCamera: (id: string, owner: P) => boolean,
  ): Set<string> | undefined {
    const defaultCount = this.defaultSubscribers.size;
    if (defaultCount === 0) return undefined;
    const demanded = new Set<string>();
    const base = defaultCameraWindow(videos, stage, maxVisibleCameras, isLiveCamera);
    for (const id of base.ids) {
      const owner = videos.get(id);
      if (owner && (defaultCount > 1 || !this.defaultSubscribers.has(owner))) demanded.add(id);
    }
    for (const owner of base.owners) {
      if (!this.defaultSubscribers.has(owner)) continue;
      for (const id of defaultCameraWindow(videos, stage, maxVisibleCameras, isLiveCamera, owner).ids) {
        demanded.add(id);
      }
    }
    return demanded;
  }

  wantedVideoLayer(
    producerId: string,
    owner: P,
    isScreen: boolean,
    defaultDemanded: ReadonlySet<string> | undefined,
  ): number | undefined {
    if (isScreen) {
      const subCount = this.subscribers.size;
      if (subCount > 1 || (subCount === 1 && !this.subscribers.has(owner))) return 2;
    }
    if (defaultDemanded?.has(producerId)) return 2;
    return this.explicitLayerFor(producerId, owner);
  }
}
