import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { h } from "vue";
import { MeetingProvider, useMeeting } from "@frappe/finch-react";
import {
  createMeetingPlugin,
  useMeeting as useVueMeeting,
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
