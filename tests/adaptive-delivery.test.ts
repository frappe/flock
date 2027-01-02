import { test } from "node:test";
import assert from "node:assert/strict";
import { MeetingSession, type LayerDemand, type RemotePublication, type SharedStageState } from "@frappe/finch/legacy";

class FakeEl {
  async play() {}
  pause() {}
  parent: FakeEl | null = null;
  constructor(readonly ownerDocument: FakeDoc) {}
  getBoundingClientRect() { return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }; }
}
class FakeDoc extends EventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  readonly counts = new Map<string, number>();
  override addEventListener(t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    super.addEventListener(t, l, o);
    this.counts.set(t, (this.counts.get(t) ?? 0) + 1);
  }
  override removeEventListener(t: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    super.removeEventListener(t, l, o);
    this.counts.set(t, Math.max(0, (this.counts.get(t) ?? 0) - 1));
  }
}

const asEl = (n: FakeEl): Element => { const r: any = n; return r; };
const cam = (id: string, connection: string): RemotePublication => ({ id, kind: "video", source: "camera", connection });
const ld = (producerId: string, spatialLayer: number): LayerDemand => ({ producerId, spatialLayer, temporalLayer: 2 });
const tick = () => new Promise((r) => setTimeout(r, 15));

function installMocks() {
  type Obs<E> = { observed: Set<Element>; disconnected: boolean; emit: (entries: E[]) => void };
  const resize: Obs<{ target: Element; contentRect: { width: number; height: number } }>[] = [];
  const intersection: Obs<{ target: Element; isIntersecting: boolean }>[] = [];
  const prev = ["ResizeObserver", "IntersectionObserver", "document", "MediaStream"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const doc = new FakeDoc();
  Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: class {} });
  const makeObs = <E>(list: Obs<E>[]) => class {
    readonly observed = new Set<Element>();
    constructor(cb: (entries: any, obs: any) => void) { list.push({ observed: this.observed, disconnected: false, emit: (e) => cb(e, this) }); }
    observe(t: Element) { this.observed.add(t); }
    unobserve(t: Element) { this.observed.delete(t); }
    disconnect() { list.find((r) => r.observed === this.observed)!.disconnected = true; this.observed.clear(); }
    takeRecords() { return []; }
  };
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: makeObs(resize) });
  Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: makeObs(intersection) });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  return { doc, resize, intersection, restore: () => { for (const [k, d] of prev) if (d) Object.defineProperty(globalThis, k, d); else delete (globalThis as any)[k]; } };
}

function fakeCall(visibleCameraLimit = 16) {
  const demands: Array<{ revision: number; visible: LayerDemand[]; pins: LayerDemand[] }> = [];
  let rev = 0;
  const call: any = {
    state: "idle", visibleCameraLimit, sharedStage: undefined as SharedStageState | undefined,
    async connect() { this.onStateChange?.(this.state = "connected"); },
    async join() { this.onStateChange?.(this.state = "joined"); },
    async leave() { rev = 0; this.onStateChange?.(this.state = "closed"); },
    async setReceiverDemand(revision: number, sel: { visible: LayerDemand[]; pins?: LayerDemand[] }) {
      rev = Math.max(rev, revision);
      demands.push({ revision, visible: sel.visible.map((d) => ({ ...d })), pins: (sel.pins ?? []).map((d) => ({ ...d })) });
      return { revision: rev };
    },
    async setPins() { return { revision: ++rev }; },
  };
  return { call, demands };
}

test("MeetingSession.createAdaptiveDelivery adapts layers, caps, visibility, cleanup, pins, and dispose restoration", async () => {
  const env = installMocks();
  try {
    const { call, demands } = fakeCall(16);
    const session = new MeetingSession(call);
    const ctrl = session.createAdaptiveDelivery({ debounceMs: 0 });
    const [el1, el2, el3] = [asEl(new FakeEl(env.doc)), asEl(new FakeEl(env.doc)), asEl(new FakeEl(env.doc))];
    ctrl.observe("cam-1", el1);
    ctrl.observe("cam-2", el2);
    const stopCam3 = ctrl.observe("cam-3", el3);
    const basePubs: RemotePublication[] = [{ id: "mic-1", kind: "audio", source: "mic", connection: "c1" }, { id: "scr-1", kind: "video", source: "screen", connection: "c1" }, cam("cam-1", "c1"), cam("cam-2", "c2"), cam("cam-3", "c3")];
    call.onStateChange(call.state = "joined");
    call.onPublications(basePubs);
    env.resize[0].emit([{ target: el1, contentRect: { width: 280, height: 158 } }, { target: el2, contentRect: { width: 520, height: 292 } }, { target: el3, contentRect: { width: 960, height: 540 } }]);
    await ctrl.flush();
    assert.deepEqual(demands.at(-1)?.visible, [ld("cam-1", 0), ld("cam-2", 1), ld("cam-3", 2)]);

    const beforeDedupe = demands.length;
    env.resize[0].emit([{ target: el1, contentRect: { width: 368, height: 207 } }]);
    call.onDaily({ messages: [{ id: "m1", connection: "c1", subject: "alice", text: "hi", time: 1 }], hands: [], reactions: [], polls: [], pinned: null });
    await ctrl.flush();
    assert.equal(demands.length, beforeDedupe);

    env.resize[0].emit([{ target: el1, contentRect: { width: 450, height: 253 } }]);
    env.intersection[0].emit([{ target: el2, isIntersecting: false }]);
    await ctrl.flush();
    assert.deepEqual(demands.at(-1)?.visible, [ld("cam-1", 1), ld("cam-3", 2)]);

    call.onSharedStage({ active: true, version: 2, epoch: 1, members: ["cam-3", "cam-1"], spotlight: "cam-3" });
    ctrl.setOptions({ debounceMs: 0, maxVisibleCameras: 1 });
    await ctrl.flush();
    assert.deepEqual(demands.at(-1)?.visible, [ld("cam-3", 2)]);
    stopCam3();
    await ctrl.flush();
    assert.deepEqual(demands.at(-1)?.visible, [ld("cam-1", 1)]);

    call.onSharedStage({ active: false, version: 3, epoch: 1, members: [], spotlight: null });
    ctrl.setOptions({ debounceMs: 0, maxVisibleCameras: 16, pauseWhenHidden: true });
    await session.setPins([ld("cam-2", 2)]);
    assert.deepEqual(demands.at(-1)?.pins, [ld("cam-2", 2)]);

    env.doc.visibilityState = "hidden";
    env.doc.dispatchEvent(new Event("visibilitychange"));
    await ctrl.flush();
    assert.deepEqual(demands.at(-1)?.visible, []);
    assert.deepEqual(demands.at(-1)?.pins, [ld("cam-2", 2)]);
    ctrl.setOptions({ debounceMs: 0, maxVisibleCameras: 16, pauseWhenHidden: false });
    await ctrl.flush();
    assert.deepEqual([demands.at(-1)?.visible, demands.at(-1)?.pins], [[ld("cam-1", 1)], [ld("cam-2", 2)]]);

    ctrl.dispose();
    await tick();
    assert.deepEqual([env.resize[0].disconnected, env.intersection[0].disconnected, env.doc.counts.get("visibilitychange")], [true, true, 0]);
    assert.deepEqual([demands.at(-1)?.visible, demands.at(-1)?.pins], [[ld("cam-1", 2), ld("cam-3", 2)], [ld("cam-2", 2)]]);

    call.onPublications([...basePubs, cam("cam-4", "c4")]);
    await tick();
    assert.deepEqual(demands.at(-1)?.visible.map((d) => d.producerId), ["cam-1", "cam-3", "cam-4"]);

    await session.leave();
    const afterLeave = demands.length;
    call.onPublications([cam("cam-5", "c5")]);
    await tick();
    assert.equal(demands.length, afterLeave);
  } finally { env.restore(); }
});

test("disposing during the first camera request restores default demand", async () => {
  const { call, demands } = fakeCall();
  const session = new MeetingSession(call);
  const controller = session.createAdaptiveDelivery();
  call.onStateChange(call.state = "joined");
  call.onPublications([cam("camera", "peer")]);
  const sent = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = call.setReceiverDemand.bind(call);
  call.setReceiverDemand = async (revision: number, selection: {visible: LayerDemand[]}) => {
    const result = await send(revision, selection);
    sent.resolve();
    await release.promise;
    return result;
  };
  const pending = controller.flush();
  await sent.promise;
  controller.dispose();
  release.resolve();
  await pending;
  await tick();
  assert.deepEqual(demands.map(d => d.visible), [[], [ld("camera", 2)]]);
  await session.leave();
});

test("hidden tabs preserve pins, failed changes reject and manual demand takes over", async () => {
  const env = installMocks();
  try {
    const { call, demands } = fakeCall();
    const session = new MeetingSession(call);
    const controller = session.createAdaptiveDelivery();
    call.onStateChange(call.state = "joined");
    call.onPublications([cam("camera", "peer"), { id: "screen", kind: "video", source: "screen", connection: "peer" }]);
    env.doc.visibilityState = "hidden";
    const pins = [ld("camera", 2), ld("screen", 1)];
    assert.deepEqual(await session.setPins(pins), { revision: 1 });
    assert.deepEqual(demands.at(-1)?.pins, pins);
    const send = call.setReceiverDemand;
    call.setReceiverDemand = async () => { throw new Error("rejected"); };
    await assert.rejects(session.setPins([]), /rejected/);
    call.setReceiverDemand = send;
    await session.setReceiverDemand(10, { visible: [ld("camera", 1)] });
    env.doc.visibilityState = "visible";
    env.doc.dispatchEvent(new Event("visibilitychange"));
    await controller.flush();
    assert.equal(demands.at(-1)?.revision, 10);
    await session.leave();
  } finally { env.restore(); }
});
