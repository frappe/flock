import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { h } from "vue";
import {
  AuthorizationError as ReactAuthorizationError,
  FinchError as ReactFinchError,
  MeetingProvider,
  useActiveSpeakers,
  useAdaptiveDelivery,
  useConnectionQuality,
  useDevices,
  useMeeting,
  useMeetingSelector,
  useMeetingSession,
  useTrack,
} from "@frappe/finch-react";
import {
  AuthorizationError as VueAuthorizationError,
  FinchError as VueFinchError,
  createMeetingPlugin,
  useActiveSpeakers as useVueActiveSpeakers,
  useAdaptiveDelivery as useVueAdaptiveDelivery,
  useConnectionQuality as useVueConnectionQuality,
  useDevices as useVueDevices,
  useMeeting as useVueMeeting,
  useMeetingSelector as useVueMeetingSelector,
  useMeetingSession as useVueMeetingSession,
  useTrack as useVueTrack,
} from "@frappe/finch-vue";
import { AuthorizationError, FinchError, MeetingSession, type AdaptiveDeliveryController, type AdaptiveDeliveryOptions } from "@frappe/finch";
test("React hook receives fake call state and provider unmount leaves its session", async () => {
  const { act, create } = await import("react-test-renderer");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let leaves = 0;
  const call: any = {
    state: "idle",
    async leave() {
      leaves++;
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  let current: any;
  const Probe = () => {
    current = useMeeting();
    return React.createElement("p", null, current.snapshot.state);
  };
  let root: any;
  await act(async () => {
    root = create(
      React.createElement(
        MeetingProvider,
        { session },
        React.createElement(Probe),
      ),
    );
  });
  await act(async () => {
    call.onStateChange("joined");
    call.onParticipants([{ connection: "c", subject: "alice" }]);
    call.onError(
      new (await import("@frappe/finch")).AuthorizationError(
        "banned",
        "Banned",
      ),
    );
  });
  assert.equal(current.snapshot.state, "joined");
  assert.equal(current.snapshot.participants[0].subject, "alice");
  assert.equal(current.snapshot.error.code, "banned");
  await act(async () => root.unmount());
  assert.equal(leaves, 1);
});
test("Vue composable receives fake call state and plugin unmount leaves its session", async () => {
  const { createRenderer } = await import("vue");
  let leaves = 0;
  const call: any = {
    state: "idle",
    async leave() {
      leaves++;
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  let current: any;
  const renderer = createRenderer<any, any>({
    createElement: () => ({}),
    createText: () => ({}),
    createComment: () => ({}),
    setText() {},
    setElementText() {},
    parentNode: () => null,
    nextSibling: () => null,
    insert() {},
    remove() {},
    patchProp() {},
  });
  const app = renderer.createApp({
    setup() {
      current = useVueMeeting();
      return () => h("p", current.snapshot.value.state);
    },
  });
  app.use(createMeetingPlugin(session));
  app.mount({});
  call.onStateChange("joined");
  call.onParticipants([{ connection: "c", subject: "bob" }]);
  assert.equal(current.snapshot.value.state, "joined");
  assert.equal(current.snapshot.value.participants[0].subject, "bob");
  app.unmount();
  assert.equal(leaves, 1);
});
test("React useMeetingSelector and useMeetingSession skip re-renders on unrelated updates", async () => {
  const { act, create } = await import("react-test-renderer");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const call: any = { state: "idle", async leave() { this.onStateChange("closed"); } };
  const session = new MeetingSession(call);
  let sessionRenders = 0, stateRenders = 0, participantRenders = 0, capturedCount = 0;
  let capturedSession: MeetingSession | undefined, capturedState = "";
  const SessionOnly = () => { sessionRenders++; capturedSession = useMeetingSession(); return React.createElement("span", null, "session"); };
  const StateOnly = () => { stateRenders++; capturedState = useMeetingSelector((s) => s.state); return React.createElement("span", null, capturedState); };
  const ParticipantsOnly = () => { participantRenders++; capturedCount = useMeetingSelector((s) => s.participants).length; return React.createElement("span", null, String(capturedCount)); };
  let root: any;
  await act(async () => {
    root = create(React.createElement(MeetingProvider, { session }, React.createElement(SessionOnly), React.createElement(StateOnly), React.createElement(ParticipantsOnly)));
  });
  assert.equal(capturedSession, session);
  assert.deepEqual([sessionRenders, stateRenders, participantRenders], [1, 1, 1]);

  await act(async () => { call.onDaily({ messages: [{ id: "m1", connection: "c1", subject: "alice", text: "hi", at: 1 }], hands: [], reactions: [], polls: [], pinned: null }); });
  assert.deepEqual([sessionRenders, stateRenders, participantRenders], [1, 1, 1]);

  await act(async () => { call.onParticipants([{ connection: "c1", subject: "alice" }]); });
  assert.deepEqual([sessionRenders, stateRenders, participantRenders, capturedCount], [1, 1, 2, 1]);

  await act(async () => { call.onStateChange("joined"); });
  assert.deepEqual([sessionRenders, stateRenders, participantRenders, capturedState], [1, 2, 2, "joined"]);

  await act(async () => root.unmount());
});
test("React useMeetingSelector handles selector and equality changes cleanly", async () => {
  const { act, create } = await import("react-test-renderer");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let activeKey = "a";
  let currentEquals: (prev: string | undefined, next: string | undefined) => boolean = Object.is;
  const call: any = { state: "joined", async leave() { this.onStateChange("closed"); } };
  const session = new MeetingSession(call);
  call.onParticipants([{ connection: "a", subject: "alice" }, { connection: "b", subject: "bob" }]);
  let observed: string | undefined, rerender!: () => void;
  function Picker() {
    const [, setTick] = React.useState(0);
    rerender = () => setTick((t) => t + 1);
    const key = activeKey;
    observed = useMeetingSelector((s) => s.participants.find((p) => p.connection === key)?.subject, currentEquals);
    return React.createElement("span", null, observed ?? "");
  }
  let root!: ReturnType<typeof create>;
  await act(async () => { root = create(React.createElement(MeetingProvider, { session }, React.createElement(Picker))); });
  assert.equal(observed, "alice");

  activeKey = "b";
  await act(async () => rerender());
  assert.equal(observed, "bob");

  const eqArgs: Array<[string | undefined, string | undefined]> = [];
  currentEquals = (prev, next) => { eqArgs.push([prev, next]); return prev === next; };
  await act(async () => rerender());
  await act(async () => { call.onParticipants([{ connection: "a", subject: "alice" }, { connection: "b", subject: "robert" }]); });
  assert.equal(observed, "robert");
  assert.deepEqual(eqArgs.at(-1), ["bob", "robert"]);
  await act(async () => root.unmount());
});
test("Vue useMeetingSelector and useMeetingSession track reactive deps, avoid ref aliasing, and use (prev, next) equality", async () => {
  const { createRenderer, ref, watch } = await import("vue");
  const call: any = { state: "idle", async leave() { this.onStateChange("closed"); } };
  const session = new MeetingSession(call);
  let capturedSession: MeetingSession | undefined, stateUpdates = 0, participantUpdates = 0, currentState = "", currentCount = 0;
  const targetId = ref("c1"), callerRefA = ref("owned-a"), callerRefB = ref("owned-b");
  const eqOrder: Array<[number, number]> = [];
  let selectedById!: { readonly value: string | undefined };
  let selectedRefVal!: { readonly value: ReturnType<typeof ref<string>> };
  const noop = () => {};
  const renderer = createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText: noop, setElementText: noop, parentNode: () => null, nextSibling: () => null, insert: noop, remove: noop, patchProp: noop,
  });
  const app = renderer.createApp({
    setup() {
      capturedSession = useVueMeetingSession();
      const state = useVueMeetingSelector((s) => s.state);
      const participants = useVueMeetingSelector((s) => s.participants);
      const count = useVueMeetingSelector((s) => s.participants.length, (prev, next) => { eqOrder.push([prev, next]); return prev === next; });
      selectedById = useVueMeetingSelector((s) => s.participants.find((p) => p.connection === targetId.value)?.subject);
      selectedRefVal = useVueMeetingSelector((s) => (s.state === "joined" ? callerRefB : callerRefA));
      watch(state, (v) => { stateUpdates++; currentState = v; }, { flush: "sync" });
      watch(participants, (v) => { participantUpdates++; currentCount = v.length; }, { flush: "sync" });
      watch(count, noop, { flush: "sync" });
      return () => h("p", state.value);
    },
  });
  app.use(createMeetingPlugin(session));
  app.mount({});
  assert.deepEqual([capturedSession, selectedRefVal.value, callerRefA.value], [session, callerRefA, "owned-a"]);

  call.onDaily({ messages: [{ id: "m1", connection: "c1", subject: "bob", text: "hi", at: 1 }], hands: [], reactions: [], polls: [], pinned: null });
  assert.deepEqual([stateUpdates, participantUpdates], [0, 0]);

  call.onParticipants([{ connection: "c1", subject: "bob" }, { connection: "c2", subject: "carol" }]);
  assert.deepEqual([stateUpdates, participantUpdates, currentCount, selectedById.value, eqOrder.at(-1)], [0, 1, 2, "bob", [0, 2]]);

  targetId.value = "c2";
  assert.equal(selectedById.value, "carol");

  call.onStateChange("joined");
  assert.deepEqual([stateUpdates, participantUpdates, currentState, selectedRefVal.value, callerRefA.value], [1, 1, "joined", callerRefB, "owned-a"]);
  app.unmount();
});
test("React StrictMode mount survives double-effect, real unmount leaves, leaveOnUnmount=false skips", async () => {
  const { act, create } = await import("react-test-renderer");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let leaves = 0;
  const makeSession = () => new MeetingSession({ state: "joined", async leave() { leaves++; } } as never);
  let root!: ReturnType<typeof create>;
  await act(async () => { root = create(React.createElement(React.StrictMode, null, React.createElement(MeetingProvider, { session: makeSession() }, React.createElement("span")))); });
  await Promise.resolve();
  assert.equal(leaves, 0);
  await act(async () => root.unmount());
  await Promise.resolve();
  assert.equal(leaves, 1);
  await act(async () => { root = create(React.createElement(MeetingProvider, { session: makeSession(), leaveOnUnmount: false }, React.createElement("span"))); });
  await act(async () => root.unmount());
  await Promise.resolve();
  assert.equal(leaves, 1);
});
test("React & Vue hooks (speakers, quality, devices seq+devicechange, adaptiveDelivery, error re-exports, useTrack)", async () => {
  assert.deepEqual([ReactFinchError, ReactAuthorizationError, VueFinchError, VueAuthorizationError], [FinchError, AuthorizationError, FinchError, AuthorizationError]);
  const { act, create } = await import("react-test-renderer");
  const { createRenderer, nextTick, ref, shallowRef } = await import("vue");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const noop = () => {}, listeners = new Set<() => void>();
  const renderer = createRenderer<Record<string, unknown>, Record<string, unknown>>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText: noop, setElementText: noop, parentNode: () => null, nextSibling: () => null, insert: noop, remove: noop, patchProp: noop,
  });
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator"), origEl = Object.getOwnPropertyDescriptor(globalThis, "Element"), origMS = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
  class FakeElement {}
  Object.defineProperty(globalThis, "Element", { value: FakeElement, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { addEventListener: (_: string, fn: () => void) => listeners.add(fn), removeEventListener: (_: string, fn: () => void) => listeners.delete(fn) } }, configurable: true });
  Object.defineProperty(globalThis, "MediaStream", { value: class { constructor(public tracks: unknown[]) {} }, configurable: true });
  try {
    const resolvers: Array<(v: MediaDeviceInfo[]) => void> = [];
    const created: Array<AdaptiveDeliveryOptions | undefined> = [];
    const observed: string[] = [];
    const setOptsCalls: Array<AdaptiveDeliveryOptions | undefined> = [];
    let unobs = 0, disposes = 0;
    type HookCall = { state: "joined"; leave(): Promise<void>; onActiveSpeakers?: (s: Array<{ connection: string; producerId: string }>) => void; onConnectionQuality?: (q: { quality: "poor"; score: number }) => void };
    const call: HookCall = { state: "joined", async leave() {} };
    const session = new MeetingSession(call as never);
    session.devices = () => new Promise<MediaDeviceInfo[]>((r) => { resolvers.push(r); });
    session.createAdaptiveDelivery = (opts?: AdaptiveDeliveryOptions): AdaptiveDeliveryController => {
      created.push(opts);
      return {
        observe(id) { observed.push(id); return () => { unobs++; }; },
        setOptions(next) { setOptsCalls.push(next); },
        async flush() {},
        dispose() { disposes++; },
      };
    };
    const devA = [{ deviceId: "a", kind: "audioinput", label: "Mic A" }] as MediaDeviceInfo[];
    const devB = [{ deviceId: "b", kind: "audioinput", label: "Mic B" }] as MediaDeviceInfo[];
    let rSpeakers: readonly unknown[] = [], rQuality = "", rDevs!: ReturnType<typeof useDevices>;
    let rAdaptive: AdaptiveDeliveryController | null = null, rDisabled: AdaptiveDeliveryController | null = null;
    let rOpts: boolean | AdaptiveDeliveryOptions = { debounceMs: 50 };
    let rRerender!: () => void;
    const RProbe = () => {
      const [, setTick] = React.useState(0);
      rRerender = () => setTick((t) => t + 1);
      rSpeakers = useActiveSpeakers();
      rQuality = useConnectionQuality().quality;
      rDevs = useDevices();
      rAdaptive = useAdaptiveDelivery(rOpts);
      rDisabled = useAdaptiveDelivery(false);
      return React.createElement("span");
    };
    let root!: ReturnType<typeof create>;
    await act(async () => { root = create(React.createElement(MeetingProvider, { session, leaveOnUnmount: false }, React.createElement(RProbe))); });
    await act(async () => {
      call.onActiveSpeakers?.([{ connection: "c1", producerId: "p1" }]);
      call.onConnectionQuality?.({ quality: "poor", score: 1 });
    });
    assert.deepEqual([rSpeakers.length, rQuality, rDisabled, created.length], [1, "poor", null, 1]);
    assert.equal(created[0]?.debounceMs, 50);
    let p2!: Promise<MediaDeviceInfo[]>;
    await act(async () => { p2 = rDevs.refresh(); });
    await act(async () => { resolvers[1]!(devB); await p2; resolvers[0]!(devA); await Promise.resolve(); });
    assert.equal(rDevs.devices[0]?.deviceId, "b");
    const prevCount = resolvers.length;
    await act(async () => { for (const fn of listeners) fn(); resolvers.at(-1)!(devB); await Promise.resolve(); });
    assert.equal(resolvers.length, prevCount + 1);
    const fakeEl: Element = new FakeElement() as never;
    const stopObs = rAdaptive!.observe("p1", fakeEl);
    stopObs();
    rOpts = { debounceMs: 120, maxVisibleCameras: 4 };
    await act(async () => rRerender());
    assert.deepEqual(setOptsCalls.at(-1), { debounceMs: 120, maxVisibleCameras: 4 });
    await act(async () => root.unmount());
    assert.deepEqual([observed.includes("p1"), unobs, disposes], [true, 1, 1]);

    let rBlocked = false, rRef!: ReturnType<typeof useTrack>;
    const rPlay = { blocked: true };
    const rEl1: HTMLMediaElement = { srcObject: null, paused: true, pause() {}, play: () => rPlay.blocked ? Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" })) : Promise.resolve() } as never;
    const rEl2: HTMLMediaElement = { srcObject: null, paused: true, pause() {}, play: () => Promise.resolve() } as never;
    const rTrack: MediaStreamTrack = { kind: "audio", readyState: "live" } as never;
    const RTrackProbe = () => { rRef = useTrack<HTMLMediaElement>(rTrack, { onBlocked: (b) => { rBlocked = b; } }); return React.createElement("span"); };
    await act(async () => { root = create(React.createElement(MeetingProvider, { session, leaveOnUnmount: false }, React.createElement(RTrackProbe))); });
    await act(async () => { rRef.current = rEl1; await Promise.resolve(); await Promise.resolve(); });
    assert.equal(rBlocked, true);
    await act(async () => { rRef.current = rEl2; await Promise.resolve(); await Promise.resolve(); });
    assert.equal(rBlocked, false);
    await act(async () => root.unmount());

    let vSpeakers!: ReturnType<typeof useVueActiveSpeakers>, vQuality!: ReturnType<typeof useVueConnectionQuality>, vDevs!: ReturnType<typeof useVueDevices>, vTrack!: ReturnType<typeof useVueTrack>;
    let vAdaptive!: ReturnType<typeof useVueAdaptiveDelivery>, vDisabled!: ReturnType<typeof useVueAdaptiveDelivery>;
    const vOpts = ref<boolean | AdaptiveDeliveryOptions>({ debounceMs: 75 });
    const warns: unknown[][] = [], origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args); };
    let shouldBlock = true;
    const fakeMediaEl: HTMLMediaElement = { srcObject: null, paused: true, pause() {}, play: () => shouldBlock ? Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" })) : Promise.resolve() } as never;
    const fakeAudioTrack: MediaStreamTrack = { kind: "audio", readyState: "live" } as never;
    const app = renderer.createApp({
      setup() {
        vSpeakers = useVueActiveSpeakers();
        vQuality = useVueConnectionQuality();
        vDevs = useVueDevices();
        vAdaptive = useVueAdaptiveDelivery(vOpts);
        vDisabled = useVueAdaptiveDelivery(false);
        vTrack = useVueTrack(shallowRef<HTMLMediaElement | null>(fakeMediaEl), ref<MediaStreamTrack | undefined>(fakeAudioTrack));
        return () => h("span");
      },
    });
    app.use(createMeetingPlugin(session, { leaveOnUnmount: false }));
    app.mount({});
    console.warn = origWarn;
    assert.equal(warns.length, 0);
    assert.equal(vDisabled.value, null);
    assert.ok(vAdaptive.value);
    assert.equal(created.at(-1)?.debounceMs, 75);
    await nextTick(); await Promise.resolve(); await Promise.resolve();
    assert.equal(vTrack.autoplayBlocked.value, true);
    shouldBlock = false;
    await vTrack.retry();
    assert.deepEqual([vTrack.autoplayBlocked.value, vSpeakers.value.length, vQuality.value.quality], [false, 1, "poor"]);
    const vStart = resolvers.length, vp2 = vDevs.refresh();
    resolvers[vStart]!(devB); await vp2; resolvers[vStart - 1]!(devA); await Promise.resolve();
    assert.equal(vDevs.devices.value[0]?.deviceId, "b");
    const vStop = vAdaptive.value!.observe("p2", fakeEl);
    vStop();
    vOpts.value = { debounceMs: 150, pauseWhenHidden: false };
    assert.deepEqual(setOptsCalls.at(-1), { debounceMs: 150, pauseWhenHidden: false });
    app.unmount();
    assert.deepEqual([observed.includes("p2"), unobs, disposes], [true, 2, 2]);
  } finally {
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav); else Reflect.deleteProperty(globalThis, "navigator");
    if (origEl) Object.defineProperty(globalThis, "Element", origEl); else Reflect.deleteProperty(globalThis, "Element");
    if (origMS) Object.defineProperty(globalThis, "MediaStream", origMS); else Reflect.deleteProperty(globalThis, "MediaStream");
  }
});
test("React & Vue UI smoke: audio tag, local mic omitted, participant name, CameraSlot, Notice dismiss, DeviceChooser pre-join, Lower hand", async () => {
  const { act, create } = await import("react-test-renderer");
  const { createRenderer, createSSRApp } = await import("vue");
  const { renderToString } = await import("@vue/server-renderer");
  const reactUi = await import("@frappe/finch-react/ui"), vueUi = await import("@frappe/finch-vue/ui");
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const session = new MeetingSession({ state: "idle", async leave() {} } as never);
  session.devices = async () => [];
  const audioTrack: MediaStreamTrack = { kind: "audio", readyState: "live", getSettings: () => ({}) } as never;
  const videoTrack: MediaStreamTrack = { kind: "video", readyState: "live", getSettings: () => ({}) } as never;
  const baseSnap = session.getSnapshot();
  const makeSnap = (role: "member" | "host") => ({
    ...baseSnap, state: "idle" as const, error: new AuthorizationError("banned", "Banned"), admission: { status: "admitted" as const, role },
    localTracks: { mic: audioTrack, camera: videoTrack },
    participants: [{ connection: "self", subject: "sub-self", name: "Self", local: true }, { connection: "rem", subject: "sub-rem", name: "Alice Display", local: false }],
    publications: [{ id: "cam-rem", kind: "video" as const, connection: "rem", source: "camera" as const }],
    remoteTracks: [{ id: "rt1", connection: "rem", track: audioTrack }],
    daily: { messages: [], polls: [], reactions: [], pinned: null, hands: [{ connection: "rem", subject: "rem", endpoint: "e1", time: 1, order: 1 }, { connection: "self", subject: "self", endpoint: "e2", time: 2, order: 2 }] },
  });
  let snap = makeSnap("member"), cleared = 0;
  session.getSnapshot = () => snap;
  session.clearError = () => { cleared++; };

  type Node = { type: string; props: Record<string, unknown>; children: Array<Node | string> | null };
  const walk = (n: unknown, out: Node[] = []): Node[] => {
    if (Array.isArray(n)) { for (const c of n) walk(c, out); }
    else if (n && typeof n === "object" && "type" in n) { const el = n as Node; out.push(el); if (el.children) walk(el.children, out); }
    return out;
  };
  let root!: ReturnType<typeof create>;
  await act(async () => { root = create(React.createElement(MeetingProvider, { session, leaveOnUnmount: false }, React.createElement(reactUi.Meeting))); });
  const nodes1 = walk(root.toJSON());
  const audios = nodes1.filter((n) => n.type === "audio"), videos = nodes1.filter((n) => n.type === "video");
  assert.deepEqual([audios.length, videos.length, videos[0]!.props.hidden, nodes1.find((n) => n.type === "fieldset")!.props.disabled], [1, 1, undefined, false]);
  assert.ok(nodes1.some((n) => n.props["data-producer-id"] === "cam-rem" && n.props["data-finch-camera-slot"] === ""));
  assert.deepEqual(nodes1.find((n) => n.type === "p" && n.props.role === "alert")!.children, ["You are banned from the room."]);
  await act(async () => { (nodes1.find((n) => n.type === "button" && n.props["data-finch-dismiss"] === "")!.props.onClick as () => void)(); });
  assert.equal(cleared, 1);
  const rText = JSON.stringify(root.toJSON());
  assert.ok(rText.includes("Alice Display") && !rText.includes("sub-rem"));
  assert.equal(nodes1.filter((n) => n.type === "button" && n.children?.includes("Lower hand")).length, 1);
  await act(async () => root.unmount());
  snap = makeSnap("host");
  await act(async () => { root = create(React.createElement(MeetingProvider, { session, leaveOnUnmount: false }, React.createElement(reactUi.Meeting))); });
  assert.equal(walk(root.toJSON()).filter((n) => n.type === "button" && n.children?.includes("Lower hand")).length, 2);
  await act(async () => root.unmount());

  snap = makeSnap("member");
  const renderVueMeeting = async () => { const a = createSSRApp(vueUi.Meeting); a.use(createMeetingPlugin(session, { leaveOnUnmount: false })); return renderToString(a); };
  const html1 = await renderVueMeeting();
  assert.match(html1, /<audio[^>]*aria-label="Audio"/);
  assert.doesNotMatch(html1, /<video[^>]*hidden/);
  assert.equal((html1.match(/<audio/g) ?? []).length, 1);
  assert.match(html1, /data-producer-id="cam-rem"/);
  assert.ok(html1.includes("Alice Display") && !html1.includes("sub-rem"));
  assert.match(html1, /<p role="alert" data-code="banned">You are banned from the room\.<\/p>/);
  assert.doesNotMatch(html1, /<fieldset[^>]*disabled/);
  assert.equal((html1.match(/Lower hand/g) ?? []).length, 1);
  let dismissClick: (() => void) | undefined;
  const noop = () => {};
  const vApp = createRenderer<Record<string, unknown>, Record<string, unknown>>({
    createElement: (tag) => ({ tag }), createText: () => ({}), createComment: () => ({}), setText: noop, setElementText: noop,
    parentNode: () => null, nextSibling: () => null, insert: noop, remove: noop,
    patchProp: (el, key, _prev, next) => { if (el.tag === "button" && key === "onClick") dismissClick = next as () => void; },
  }).createApp(vueUi.Notice);
  vApp.use(createMeetingPlugin(session, { leaveOnUnmount: false }));
  vApp.mount({});
  dismissClick?.();
  vApp.unmount();
  assert.equal(cleared, 2);
  snap = makeSnap("host");
  assert.equal(((await renderVueMeeting()).match(/Lower hand/g) ?? []).length, 2);
});

test("React chat submits once while pending and keeps the next draft", async () => {
  const {act,create} = await import("react-test-renderer");
  const {DailyPanel} = await import("@frappe/finch-react/ui");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const sent:string[]=[];
  const delivery=Promise.withResolvers<void>();
  const session=new MeetingSession({
    state:"joined",async leave(){},
    sendChat(text:string){sent.push(text);return delivery.promise;},
  } as any);
  let root:any;
  await act(async()=>{root=create(React.createElement(MeetingProvider,{session},React.createElement(DailyPanel)));});
  try {
    await act(async()=>root.root.findAllByType("button")[0].props.onClick());
    const draft=(value:string)=>root.root.findByType("input").props.onChange({target:{value}});
    await act(async()=>draft("first"));
    const submit=()=>root.root.findByType("form").props.onSubmit({preventDefault(){}});
    await act(async()=>{submit();submit();});
    assert.deepEqual(sent,["first"]);
    assert.equal(root.root.findByProps({type:"submit"}).props.disabled,true);
    await act(async()=>draft("next"));
    await act(async()=>delivery.resolve());
    assert.equal(root.root.findByType("input").props.value,"next");
    assert.equal(root.root.findByProps({type:"submit"}).props.disabled,false);
    await act(async()=>submit());
    assert.deepEqual(sent,["first","next"]);
  } finally {await act(async()=>root.unmount());}
});

test("Vue chat submits once while pending and keeps the next draft", async () => {
  const { createRenderer } = await import("vue");
  const { DailyPanel } = await import("@frappe/finch-vue/ui");
  const sent: string[] = [];
  const delivery = Promise.withResolvers<void>();
  const session = new MeetingSession({
    state: "joined", async leave() {},
    sendChat(text: string) { sent.push(text); return delivery.promise; },
  } as any);
  class Input { value = ""; }
  const original = Object.getOwnPropertyDescriptor(globalThis, "HTMLInputElement");
  Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: Input });
  const elements: { type: string; props: Record<string, any> }[] = [];
  const renderer = createRenderer<any, any>({
    createElement: (type) => { const el = { type, props: {} }; elements.push(el); return el; },
    createText: () => ({}), createComment: () => ({}), setText() {}, setElementText() {},
    parentNode: () => ({}), nextSibling: () => null, insert() {}, remove() {},
    patchProp(el, key, _previous, next) { el.props[key] = next; },
  });
  const app = renderer.createApp(DailyPanel);
  app.use(createMeetingPlugin(session));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const prop = (type: string, key: string) => elements.findLast((el) => el.type === type && key in el.props)!.props[key];
  const draft = (value: string) => prop("input", "onInput")({ target: Object.assign(new Input(), { value }) });
  const submit = () => prop("form", "onSubmit")({ preventDefault() {} });
  try {
    app.mount({});
    elements.find((el) => el.type === "button")!.props.onClick();
    await settle();
    draft("first");
    submit();
    submit();
    await settle();
    assert.deepEqual(sent, ["first"]);
    assert.equal(prop("button", "disabled"), true);
    draft("next");
    delivery.resolve();
    await settle();
    assert.equal(prop("input", "value"), "next");
    assert.equal(prop("button", "disabled"), false);
    submit();
    assert.deepEqual(sent, ["first", "next"]);
  } finally {
    app.unmount();
    if (original) Object.defineProperty(globalThis, "HTMLInputElement", original);
    else Reflect.deleteProperty(globalThis, "HTMLInputElement");
  }
});
