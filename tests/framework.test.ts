import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { h } from "vue";
import {
  MeetingProvider,
  useMeeting,
  useMeetingSelector,
  useMeetingSession,
} from "@frappe/finch-react";
import {
  createMeetingPlugin,
  useMeeting as useVueMeeting,
  useMeetingSelector as useVueMeetingSelector,
  useMeetingSession as useVueMeetingSession,
} from "@frappe/finch-vue";
import { MeetingSession } from "@frappe/finch";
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
