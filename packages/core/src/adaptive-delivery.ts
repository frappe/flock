import type { Call, LayerDemand, RemotePublication, SharedStageState, State } from "./index.js";

export interface DeliverySnapshot {
  readonly state: State;
  readonly recovery?: Parameters<NonNullable<Call["onRecoveryChange"]>>[0];
  readonly publications: readonly RemotePublication[];
  readonly sharedStage?: SharedStageState;
  readonly visibleCameraLimit: number;
  readonly remoteTracks: readonly { readonly id: string; readonly track: MediaStreamTrack; readonly connection?: string }[];
}

export interface AdaptiveDeliveryOptions {
  readonly debounceMs?: number;
  readonly pauseWhenHidden?: boolean;
  readonly maxVisibleCameras?: number;
}

export interface AdaptiveDeliveryController {
  observe(producerId: string, element: Element): () => void;
  setOptions(options?: AdaptiveDeliveryOptions): void;
  flush(): Promise<void>;
  dispose(): void;
}

interface Host {
  getSnapshot(): DeliverySnapshot;
  subscribe(listener: () => void): () => void;
  currentRevision(): number;
  sendReceiverDemand(revision: number, selection: { visible: LayerDemand[]; pins?: LayerDemand[] }): Promise<{ revision: number }>;
  sendPins(pins: LayerDemand[]): Promise<{ revision: number }>;
  reportError(error: unknown): void;
}

type Mode = "idle" | "adaptive" | "fallback";
type Obs = { id: string; intersecting: boolean; measured: boolean; w: number; h: number };
type Metric = { intersecting: boolean; measured: boolean; score: number; w?: number; h?: number; inPip: boolean };

const MAX_VISIBLE = 49;
const isCamera = (p: RemotePublication) => p.kind === "video" && p.source !== "screen";
const clampLayer = (v: number) => (!Number.isFinite(v) || v <= 0 ? 0 : v >= 2 ? 2 : Math.trunc(v));
const clampLimit = (v: number) => Math.max(0, Math.min(MAX_VISIBLE, Math.trunc(v)));
const clonePins = (list: readonly LayerDemand[]) => Object.freeze(list.map((p) => Object.freeze({ ...p })));
const demandKey = (visible: readonly LayerDemand[], pins: readonly LayerDemand[]) =>
  [visible, pins]
    .map((list) => [...list].sort((a, b) => a.producerId.localeCompare(b.producerId)).map((d) => `${d.producerId}:${d.spatialLayer}:${d.temporalLayer}`).join(","))
    .join("|");

function selectLayer(w: number, h: number, prev?: number): number {
  const dLow = prev === 0 ? 24 : prev !== undefined ? -24 : 0;
  const dMed = prev === 1 ? 24 : prev === 2 ? -24 : 0;
  if (w <= 360 + dLow && h <= 240 + dLow) return 0;
  return w <= 720 + dMed && h <= 480 + dMed ? 1 : 2;
}

function stageRanks(stage: SharedStageState | undefined): Map<string, number> {
  const ranks = new Map<string, number>();
  if (!stage?.active) return ranks;
  stage.members.forEach((id, i) => ranks.set(id, i));
  if (stage.spotlight) ranks.set(stage.spotlight, -1);
  return ranks;
}

function bindPipWindow(event: Event, onResize: () => void) {
  if (!("pictureInPictureWindow" in event)) return undefined;
  const w = event.pictureInPictureWindow;
  if (typeof w !== "object" || w === null || !("width" in w) || !("height" in w) || typeof w.width !== "number" || typeof w.height !== "number") return undefined;
  if ("addEventListener" in w && typeof w.addEventListener === "function") w.addEventListener("resize", onResize);
  const remove = "removeEventListener" in w && typeof w.removeEventListener === "function" ? w.removeEventListener.bind(w) : undefined;
  return {
    get width() { return typeof w.width === "number" ? w.width : 0; },
    get height() { return typeof w.height === "number" ? w.height : 0; },
    stop: () => { remove?.("resize", onResize); },
  };
}

function buildMetrics(observations: ReadonlyMap<Element, Obs>, doc: Document | undefined, snap: DeliverySnapshot) {
  const pipEl = doc?.pictureInPictureElement ?? null;
  const pipIds = new Set<string>();
  if (pipEl && "srcObject" in pipEl && typeof MediaStream !== "undefined" && pipEl.srcObject instanceof MediaStream) {
    const tracks = pipEl.srcObject.getVideoTracks();
    for (const r of snap.remoteTracks) if (tracks.includes(r.track)) pipIds.add(r.id);
  }
  const byId = new Map<string, Metric>();
  for (const [el, o] of observations) {
    let m = byId.get(o.id);
    if (!m) byId.set(o.id, (m = { intersecting: false, measured: false, score: 0, inPip: pipIds.has(o.id) }));
    if (!m.inPip && pipEl && (el === pipEl || (typeof el.contains === "function" && el.contains(pipEl)))) m.inPip = true;
    const r = !o.measured && typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : undefined;
    const w = o.measured ? o.w : (r?.width ?? 0);
    const h = o.measured ? o.h : (r?.height ?? 0);
    const pos = w > 0 && h > 0;
    const vis = o.intersecting && (!o.measured || pos);
    if (o.measured) m.measured = true;
    if (vis) m.intersecting = true;
    const score = pos ? w * h * (vis ? 1e9 : 1) : 0;
    if (score > m.score) Object.assign(m, { score, w, h });
  }
  for (const id of pipIds) if (!byId.has(id)) byId.set(id, { intersecting: false, measured: false, score: 0, inPip: true });
  return byId;
}

export function createAdaptiveDeliveryManager(host: Host) {
  let mode: Mode = "idle";
  let activeToken: symbol | undefined;
  let epoch = 0;
  let revision = 0;
  let dirty = false;
  let leaving = false;
  let acknowledged = 0;
  let flushAgain = false;
  let pins: readonly LayerDemand[] = Object.freeze([]);
  let stash: { mode: Mode; dirty: boolean; pins: readonly LayerDemand[]; revision: number } | undefined;
  let lastAckedKey: string | undefined;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let options: AdaptiveDeliveryOptions = {};
  const observations = new Map<Element, Obs>();
  let previousLayers = new Map<string, number>();
  let resizeObserver: ResizeObserver | undefined;
  let intersectionObserver: IntersectionObserver | undefined;
  let doc: Document | undefined;
  let pipWindow: ReturnType<typeof bindPipWindow>;

  const syncRev = (r: number | undefined) => { if (typeof r === "number" && Number.isSafeInteger(r) && r > revision) revision = r; };
  const canSend = (snap: DeliverySnapshot) => !leaving && snap.state === "joined" && snap.recovery !== "recovering";
  const resetRun = () => {
    epoch += 1;
    clearTimeout(timer);
    timer = lastAckedKey = inFlight = undefined;
    flushAgain = false;
  };
  const stopDemand = (isLeaving: boolean) => {
    leaving = isLeaving;
    stash = undefined;
    dirty = false;
    if (isLeaving) {
      revision = acknowledged = 0;
      pins = Object.freeze([]);
    }
    if (mode === "fallback") mode = "idle";
    resetRun();
  };
  const onVisibility = () => { if (mode === "adaptive") schedule(doc?.visibilityState === "hidden" ? undefined : 0); };
  const onPip = (event?: Event) => {
    if (mode !== "adaptive") return;
    pipWindow?.stop();
    pipWindow = event ? bindPipWindow(event, () => schedule()) : undefined;
    schedule(0);
  };
  const onLeavePip = () => onPip();
  const bindDoc = (next: Document | undefined) => {
    if (next === doc) return;
    pipWindow?.stop();
    pipWindow = undefined;
    for (const [target, on] of [[doc, false], [next, true]] as const) {
      if (!target) continue;
      const m = on ? "addEventListener" : "removeEventListener";
      target[m]("visibilitychange", onVisibility);
      target[m]("enterpictureinpicture", onPip, true);
      target[m]("leavepictureinpicture", onLeavePip, true);
    }
    doc = next;
  };
  const teardownActive = () => {
    bindDoc(undefined);
    resizeObserver?.disconnect();
    intersectionObserver?.disconnect();
    resizeObserver = intersectionObserver = activeToken = undefined;
    observations.clear();
    previousLayers = new Map();
  };
  const dropEl = (el: Element) => {
    observations.delete(el);
    resizeObserver?.unobserve(el);
    intersectionObserver?.unobserve(el);
  };
  const ensureObservers = () => {
    if (!resizeObserver && typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver((entries) => {
        let changed = false;
        for (const e of entries) {
          const obs = observations.get(e.target);
          const { width: w, height: h } = e.contentRect;
          if (obs && (!obs.measured || obs.w !== w || obs.h !== h)) {
            Object.assign(obs, { measured: true, w, h });
            changed = true;
          }
        }
        if (changed && mode === "adaptive") schedule();
      });
    }
    if (!intersectionObserver && typeof IntersectionObserver !== "undefined") {
      intersectionObserver = new IntersectionObserver((entries) => {
        let changed = false;
        for (const e of entries) {
          const obs = observations.get(e.target);
          if (obs && obs.intersecting !== Boolean(e.isIntersecting)) {
            obs.intersecting = Boolean(e.isIntersecting);
            changed = true;
          }
        }
        if (changed && mode === "adaptive") schedule();
      });
    }
  };

  const plan = (snap: DeliverySnapshot, adaptive: boolean) => {
    const limit = Math.min(clampLimit(snap.visibleCameraLimit), adaptive && options.maxVisibleCameras !== undefined ? clampLimit(options.maxVisibleCameras) : MAX_VISIBLE);
    const hidden = adaptive && doc?.visibilityState === "hidden" && (options.pauseWhenHidden ?? true);
    const metrics = adaptive ? buildMetrics(observations, doc, snap) : undefined;
    const byId = new Map(snap.publications.map((p) => [p.id, p]));
    const stageActive = Boolean(snap.sharedStage?.active);
    const nextLayers = new Map<string, number>();
    const outPins: LayerDemand[] = [];
    const pinnedCams = new Set<string>();
    const layerOf = (id: string) => {
      const m = metrics?.get(id);
      if (!m) return undefined;
      const prev = previousLayers.get(id);
      if (m.inPip) return pipWindow && pipWindow.width > 0 && pipWindow.height > 0 ? selectLayer(pipWindow.width, pipWindow.height, prev) : 2;
      return m.w !== undefined && m.h !== undefined ? selectLayer(m.w, m.h, prev) : m.measured ? undefined : 1;
    };

    for (const pin of pins) {
      const pub = pin && typeof pin.producerId === "string" ? byId.get(pin.producerId) : undefined;
      if (!pub || pub.kind !== "video") continue;
      const sl = Math.max(clampLayer(pin.spatialLayer), metrics && isCamera(pub) ? (layerOf(pub.id) ?? 0) : 0);
      const tl = clampLayer(pin.temporalLayer);
      const existing = outPins.find((d) => d.producerId === pub.id);
      if (existing) {
        existing.spatialLayer = Math.max(existing.spatialLayer, sl);
        existing.temporalLayer = Math.max(existing.temporalLayer, tl);
      } else if (outPins.length < MAX_VISIBLE && (!isCamera(pub) || pinnedCams.size < (stageActive ? limit : MAX_VISIBLE))) {
        if (isCamera(pub)) pinnedCams.add(pub.id);
        outPins.push({ producerId: pub.id, spatialLayer: sl, temporalLayer: tl });
      }
    }
    for (const d of outPins) if (pinnedCams.has(d.producerId)) nextLayers.set(d.producerId, d.spatialLayer);

    const budget = stageActive ? Math.max(0, limit - pinnedCams.size) : limit;
    const ranks = stageRanks(snap.sharedStage);
    const candidates: Array<{ id: string; rank: number; layer: number }> = [];
    for (const pub of snap.publications) {
      if (!isCamera(pub) || pinnedCams.has(pub.id)) continue;
      if (metrics) {
        const m = metrics.get(pub.id);
        const layer = layerOf(pub.id);
        if (!m || layer === undefined || (hidden ? !m.inPip : !m.inPip && !m.intersecting)) continue;
        candidates.push({ id: pub.id, rank: m.inPip ? -2 : (ranks.get(pub.id) ?? Infinity), layer });
      } else {
        candidates.push({ id: pub.id, rank: ranks.get(pub.id) ?? Infinity, layer: 2 });
      }
    }
    if (adaptive || stageActive) candidates.sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank));
    const visible = candidates.slice(0, budget).map((c) => {
      nextLayers.set(c.id, c.layer);
      return { producerId: c.id, spatialLayer: c.layer, temporalLayer: 2 };
    });
    return { visible, pins: outPins, nextLayers, hidden };
  };

  const flush = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    if (mode === "idle" || leaving) return Promise.resolve();
    if (inFlight) {
      flushAgain = true;
      return inFlight;
    }
    const runEpoch = epoch;
    return (inFlight = Promise.resolve().then(async () => {
      try {
        do {
          if (epoch !== runEpoch || !canSend(host.getSnapshot())) return;
          flushAgain = false;
          const snap = host.getSnapshot();
          const adaptive = mode === "adaptive";
          if (adaptive && !dirty && !pins.length && !snap.publications.some(isCamera)) return;
          const next = plan(snap, adaptive);
          const key = demandKey(next.visible, next.pins);
          if (key === lastAckedKey) return;
          syncRev(host.currentRevision());
          const sent = ++revision;
          if (adaptive) dirty = true;
          const result = await host.sendReceiverDemand(sent, { visible: next.visible, pins: next.pins });
          if (runEpoch !== epoch || leaving) return;
          acknowledged = result.revision;
          syncRev(acknowledged);
          if (acknowledged !== sent) throw new Error("Camera demand superseded");
          lastAckedKey = key;
          if (!next.hidden) previousLayers = next.nextLayers;
        } while (flushAgain);
      } finally {
        if (runEpoch === epoch) inFlight = undefined;
      }
    }));
  };

  const refresh = () => { void flush().catch(host.reportError); };

  function schedule(delay?: number) {
    if (mode !== "adaptive") return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; refresh(); }, Math.max(0, delay ?? options.debounceMs ?? 150));
  }

  const trigger = () => (mode === "fallback" ? refresh() : mode === "adaptive" ? schedule() : undefined);

  let prev = host.getSnapshot();
  host.subscribe(() => {
    const snap = host.getSnapshot();
    const stateChanged = snap.state !== prev.state;
    const wasRecovering = prev.recovery === "recovering";
    const changed = snap.publications !== prev.publications || snap.sharedStage !== prev.sharedStage || snap.visibleCameraLimit !== prev.visibleCameraLimit || (snap.remoteTracks !== prev.remoteTracks && Boolean(doc?.pictureInPictureElement));
    prev = snap;

    if (stateChanged && snap.state === "closed") {
      const nextStash = !leaving && (dirty || mode === "fallback") ? { mode, dirty, pins, revision } : undefined;
      stopDemand(true);
      leaving = false;
      stash = nextStash;
      previousLayers.clear();
    } else if (snap.recovery === "recovering") {
      if (stash) {
        ({ dirty, pins } = stash);
        syncRev(stash.revision);
        if (mode === "idle") mode = stash.mode;
        stash = undefined;
      }
      resetRun();
    } else if (snap.recovery === "authority_required" || snap.recovery === "exhausted") {
      stopDemand(true);
    } else if ((stateChanged && snap.state === "joined") || (wasRecovering && canSend(snap))) {
      if (stateChanged) {
        leaving = false;
        stash = undefined;
      }
      lastAckedKey = undefined;
      trigger();
    } else if (changed) {
      trigger();
    }
  });

  return {
    create(initial: AdaptiveDeliveryOptions = {}): AdaptiveDeliveryController {
      stash = undefined;
      teardownActive();
      resetRun();
      const token = Symbol("adaptive");
      activeToken = token;
      mode = "adaptive";
      options = { ...initial };
      bindDoc(typeof document !== "undefined" ? document : undefined);
      return {
        observe(producerId, element) {
          if (activeToken !== token) return () => {};
          bindDoc(element.ownerDocument ?? (typeof document !== "undefined" ? document : undefined));
          if (observations.get(element)?.id !== producerId) {
            observations.set(element, { id: producerId, intersecting: true, measured: false, w: 0, h: 0 });
            ensureObservers();
            resizeObserver?.observe(element);
            intersectionObserver?.observe(element);
            schedule();
          }
          return () => {
            if (activeToken !== token || observations.get(element)?.id !== producerId) return;
            dropEl(element);
            schedule();
          };
        },
        setOptions(next = {}) {
          if (activeToken !== token) return;
          if (options.debounceMs === next.debounceMs && options.pauseWhenHidden === next.pauseWhenHidden && options.maxVisibleCameras === next.maxVisibleCameras) return;
          options = { ...next };
          schedule();
        },
        flush: () => (activeToken === token ? flush() : Promise.resolve()),
        dispose() {
          if (activeToken !== token) return;
          teardownActive();
          resetRun();
          const snap = host.getSnapshot();
          if (dirty && !leaving && snap.state !== "idle" && !(snap.state === "closed" && snap.recovery !== "recovering")) {
            mode = "fallback";
            if (canSend(snap)) refresh();
          } else {
            mode = "idle";
          }
        },
      };
    },
    async manualDemand(rev: number, selection: { visible: LayerDemand[]; pins?: LayerDemand[] }) {
      teardownActive();
      mode = "idle";
      stopDemand(false);
      syncRev(rev);
      pins = clonePins(selection.pins ?? []);
      const res = await host.sendReceiverDemand(rev, selection);
      syncRev(res?.revision);
      return res;
    },
    async setPins(nextPins: LayerDemand[]) {
      stash = undefined;
      pins = clonePins(nextPins);
      if (mode !== "idle" && canSend(host.getSnapshot())) {
        await flush();
        return { revision: acknowledged };
      }
      revision += 1;
      const res = await host.sendPins(nextPins);
      syncRev(res?.revision);
      return res;
    },
    sendDefaults() {
      teardownActive();
      resetRun();
      mode = "fallback";
      refresh();
    },
    onJoinStart: () => stopDemand(false),
    onLeave: () => stopDemand(true),
  };
}
