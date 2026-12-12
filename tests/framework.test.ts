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
  const call: any = {
    state: "idle",
    async leave() {
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  let sessionRenders = 0;
  let stateRenders = 0;
  let participantRenders = 0;
  let capturedSession: MeetingSession | undefined;
  let capturedState = "";
  let capturedCount = 0;
  const SessionOnly = () => {
    sessionRenders++;
    capturedSession = useMeetingSession();
    return React.createElement("span", null, "session");
  };
  const StateOnly = () => {
    stateRenders++;
    capturedState = useMeetingSelector((s) => s.state);
    return React.createElement("span", null, capturedState);
  };
  const ParticipantsOnly = () => {
    participantRenders++;
    const participants = useMeetingSelector((s) => s.participants);
    capturedCount = participants.length;
    return React.createElement("span", null, String(capturedCount));
  };
  let root: any;
  await act(async () => {
    root = create(
      React.createElement(
        MeetingProvider,
        { session },
        React.createElement(SessionOnly),
        React.createElement(StateOnly),
        React.createElement(ParticipantsOnly),
      ),
    );
  });
  assert.equal(capturedSession, session);
  assert.equal(sessionRenders, 1);
  assert.equal(stateRenders, 1);
  assert.equal(participantRenders, 1);

  await act(async () => {
    call.onDaily({
      messages: [{ id: "m1", connection: "c1", subject: "alice", text: "hi", at: 1 }],
      hands: [],
      reactions: [],
      polls: [],
      pinned: null,
    });
  });
  assert.equal(sessionRenders, 1);
  assert.equal(stateRenders, 1);
  assert.equal(participantRenders, 1);

  await act(async () => {
    call.onParticipants([{ connection: "c1", subject: "alice" }]);
  });
  assert.equal(sessionRenders, 1);
  assert.equal(stateRenders, 1);
  assert.equal(participantRenders, 2);
  assert.equal(capturedCount, 1);

  await act(async () => {
    call.onStateChange("joined");
  });
  assert.equal(sessionRenders, 1);
  assert.equal(stateRenders, 2);
  assert.equal(participantRenders, 2);
  assert.equal(capturedState, "joined");

  await act(async () => root.unmount());
});
test("Vue useMeetingSelector and useMeetingSession only update when selected slice changes", async () => {
  const { createRenderer, watch } = await import("vue");
  const call: any = {
    state: "idle",
    async leave() {
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  let capturedSession: MeetingSession | undefined;
  let stateUpdates = 0;
  let participantUpdates = 0;
  let currentState = "";
  let currentCount = 0;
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
      capturedSession = useVueMeetingSession();
      const state = useVueMeetingSelector((s) => s.state);
      const participants = useVueMeetingSelector((s) => s.participants);
      watch(state, (value) => {
        stateUpdates++;
        currentState = value;
      }, { flush: "sync" });
      watch(participants, (value) => {
        participantUpdates++;
        currentCount = value.length;
      }, { flush: "sync" });
      return () => h("p", state.value);
    },
  });
  app.use(createMeetingPlugin(session));
  app.mount({});
  assert.equal(capturedSession, session);

  call.onDaily({
    messages: [{ id: "m1", connection: "c1", subject: "bob", text: "hi", at: 1 }],
    hands: [],
    reactions: [],
    polls: [],
    pinned: null,
  });
  assert.equal(stateUpdates, 0);
  assert.equal(participantUpdates, 0);

  call.onParticipants([{ connection: "c1", subject: "bob" }]);
  assert.equal(stateUpdates, 0);
  assert.equal(participantUpdates, 1);
  assert.equal(currentCount, 1);

  call.onStateChange("joined");
  assert.equal(stateUpdates, 1);
  assert.equal(participantUpdates, 1);
  assert.equal(currentState, "joined");

  app.unmount();
});
