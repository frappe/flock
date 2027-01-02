import { createAdaptiveDeliveryManager, type AdaptiveDeliveryController, type DeliverySnapshot } from '../adaptive-delivery.js';
import type { Call as Engine, LayerDemand as EngineDemand } from '../index.js';
import { attachTrack } from '../attach-track.js';
import { sameList } from './store.js';
import { ME, type LayerDemand, type Participant, type Unsubscribe, type VideoSource } from './types.js';

interface Tile {
  readonly element: HTMLVideoElement;
  readonly participantId: string | typeof ME;
  readonly source: VideoSource;
  track?: MediaStreamTrack;
  detach?: () => void;
  publication?: string;
  unobserve?: () => void;
}

interface TileHost {
  readonly engine: Engine;
  delivery(): DeliverySnapshot;
  subscribe(listener: () => void): Unsubscribe;
  participant(id: string | typeof ME): Participant | undefined;
  localTrack(source: VideoSource): MediaStreamTrack | undefined;
  failed(error: unknown): void;
}

const toEngine = (demand: LayerDemand): EngineDemand =>
  ({ producerId: demand.publicationId, spatialLayer: demand.spatialLayer, temporalLayer: demand.temporalLayer });

export class VideoTiles {
  private readonly tiles = new Set<Tile>();
  private readonly manager: ReturnType<typeof createAdaptiveDeliveryManager>;
  private controller?: AdaptiveDeliveryController;
  private manual = false;
  private automatic = false;
  private pinned: readonly string[] = Object.freeze([]);
  private sentPins: readonly string[] = [];

  constructor(private readonly host: TileHost, private readonly options: { maxCameras?: number; pauseWhenHidden?: boolean }) {
    this.manager = createAdaptiveDeliveryManager({
      getSnapshot: () => host.delivery(),
      subscribe: listener => host.subscribe(listener),
      currentRevision: () => host.engine.receiverDemandRevision,
      sendReceiverDemand: (revision, selection) => host.engine.setReceiverDemand(revision, selection),
      sendPins: pins => host.engine.setPins(pins),
      reportError: error => { if (host.delivery().state === 'joined') host.failed(error); },
    });
  }

  get pinnedIds(): readonly string[] { return this.pinned; }

  attach(element: HTMLVideoElement, participantId: string | typeof ME, source: VideoSource): Unsubscribe {
    for (const tile of this.tiles) if (tile.element === element) this.remove(tile);
    const tile: Tile = { element, participantId, source };
    element.muted = element.playsInline = true;
    this.tiles.add(tile);
    if (!this.controller && !this.manual) this.observeTiles();
    this.update(tile);
    return () => this.remove(tile);
  }

  async pin(participantId: string, pinned: boolean): Promise<void> {
    const others = this.pinned.filter(id => id !== participantId);
    this.pinned = Object.freeze(pinned ? [...others, participantId] : others);
    if (pinned && !this.controller && !this.manual) this.receiveDefaults();
    await this.sendPins();
  }

  async setDemand(demand: { visible: readonly LayerDemand[]; pinned?: readonly LayerDemand[] } | null): Promise<void> {
    this.manual = demand !== null;
    this.stopObserving();
    if (!demand) {
      if (this.tiles.size) this.observeTiles(); else this.receiveDefaults();
      for (const tile of this.tiles) this.update(tile);
      return;
    }
    const { sharedStage, visibleCameraLimit } = this.host.delivery(), pins = (demand.pinned ?? []).map(toEngine);
    const room = Math.max(0, visibleCameraLimit - (sharedStage?.active ? pins.length : 0));
    await this.manager.manualDemand(this.host.engine.receiverDemandRevision + 1, { visible: demand.visible.slice(0, room).map(toEngine), pins });
  }

  joining(): void { this.manager.onJoinStart(); }

  left(): void {
    this.manager.onLeave();
    this.manual = this.automatic = false;
    this.pinned = Object.freeze([]);
    this.sentPins = [];
  }

  rejoined(): void { this.sentPins = []; }

  sync(participants: readonly Participant[]): void {
    if (this.tiles.size && !this.controller && !this.manual) this.observeTiles();
    for (const tile of this.tiles) this.update(tile);
    if (this.host.delivery().state !== 'joined') return;
    const present = this.pinned.filter(id => participants.some(participant => participant.id === id));
    if (present.length !== this.pinned.length) this.pinned = Object.freeze(present);
    this.sendPins().catch((error: unknown) => this.host.failed(error));
  }

  private observeTiles(): void {
    this.automatic = false;
    this.controller = this.manager.create({ pauseWhenHidden: this.options.pauseWhenHidden, maxVisibleCameras: this.options.maxCameras });
  }

  private receiveDefaults(): void {
    if (this.automatic) return;
    this.automatic = true;
    this.manager.sendDefaults();
  }

  private stopObserving(): void {
    for (const tile of this.tiles) {
      tile.unobserve?.();
      tile.publication = tile.unobserve = undefined;
    }
    this.controller?.dispose();
    this.controller = undefined;
    this.automatic = false;
    this.sentPins = [];
  }

  private async sendPins(): Promise<void> {
    if (this.manual || this.host.delivery().state !== 'joined') return;
    const ids: string[] = [];
    for (const { id, connection, source } of this.host.delivery().publications)
      if (source === 'camera' && connection !== undefined && this.pinned.includes(connection)) ids.push(id);
    if (sameList(ids, this.sentPins)) return;
    this.sentPins = ids;
    await this.manager.setPins(ids.map(producerId => ({ producerId, spatialLayer: 2, temporalLayer: 2 })));
  }

  private remove(tile: Tile): void {
    if (!this.tiles.delete(tile)) return;
    tile.detach?.();
    tile.unobserve?.();
  }

  private update(tile: Tile): void {
    const participant = this.host.participant(tile.participantId);
    const local = tile.participantId === ME || participant?.isLocal === true;
    const track = local ? this.host.localTrack(tile.source) : participant?.[tile.source].track;
    if (tile.track !== track) {
      const previous = tile.detach;
      tile.track = track;
      tile.detach = track && attachTrack(tile.element, track, () => {});
      if (!track) previous?.();
    }
    const publication = local ? undefined : this.publicationOf(tile);
    if (tile.publication === publication) return;
    const { unobserve } = tile;
    tile.publication = publication;
    tile.unobserve = publication === undefined ? undefined : this.controller?.observe(publication, tile.element);
    if (publication === undefined) unobserve?.();
  }

  private publicationOf(tile: Tile): string | undefined {
    if (!this.controller) return undefined;
    return this.host.delivery().publications.find(({ connection, source }) => connection === tile.participantId && source === tile.source)?.id;
  }
}
