import { test } from "node:test";
import assert from "node:assert/strict";
import { MeetingSession, AuthorizationError, DEFAULT_VISIBLE_CAMERA_LIMIT } from "@frappe/finch";
test("visible-camera budget defaults to 16 and follows the joined gateway", async () => {
  assert.equal(DEFAULT_VISIBLE_CAMERA_LIMIT, 16);
  const session = new MeetingSession({ state:"idle", visibleCameraLimit: 25 } as any);
  assert.equal(session.visibleCameraLimit, 25);
  const fresh = new MeetingSession({state:"idle"} as any);
  assert.equal(fresh.visibleCameraLimit, 16);
});
test("session exposes immutable connection and typed closure state from one core call", async () => {
  const call: any = {
    state: "idle",
    async connect() {
      this.state = "connected";
      this.onStateChange(this.state);
    },
    async join() {
      this.state = "joined";
      this.onStateChange(this.state);
    },
    async leave() {
      this.state = "closed";
      this.onStateChange(this.state);
    },
  };
  const session = new MeetingSession(call);
  const before = session.getSnapshot();
  let changes = 0;
  const stop = session.subscribe(() => changes++);
  await session.join("ws://fake", { token: "grant", project: "p", room: "r", session: "s", incarnation: 1 });
  assert.equal(session.getSnapshot().state, "joined");
  assert.equal(before.state, "idle");
  call.onError(new AuthorizationError("removed", "Removed"));
  assert.equal(session.getSnapshot().error?.code, "removed");
  assert.ok(changes > 0);
  stop();
  await session.leave();
});
test("local capture, remote publication removal and closure reconcile the public snapshot", async () => {
  const track = Object.assign(new EventTarget(), { kind: "video" });
  const call: any = {
    state: "joined",
    async publish() {
      return track;
    },
    async unpublish() {},
    async leave() {
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  call.onStateChange("joined");
  await session.setSource("camera", true);
  assert.equal(session.getSnapshot().localTracks.camera, track);
  call.onTrack(track, "publication", "connection");
  assert.equal(session.getSnapshot().remoteTracks[0].connection, "connection");
  call.onTrackClosed("publication");
  assert.equal(session.getSnapshot().remoteTracks.length, 0);
  track.dispatchEvent(new Event("ended"));
  assert.equal(session.getSnapshot().localTracks.camera, undefined);
  await session.leave();
  assert.deepEqual(session.getSnapshot().localTracks, {});
  assert.equal(session.getSnapshot().state, "closed");
});
test("a pending join rejects another activation and an operation failure stays visible", async () => {
  let connected: () => void = () => {};
  const call: any = {
    state: "idle",
    connect: () => new Promise<void>((r) => (connected = r)),
    async join() {
      this.onStateChange("joined");
    },
    async publish() {
      throw new AuthorizationError("forbidden", "Publishing denied");
    },
  };
  const session = new MeetingSession(call);
  const first = session.join("ws://fake", {
    token: "t",
    project: "p",
    room: "r",
    session: "s",
    incarnation: 1,
  });
  await assert.rejects(
    session.join("ws://fake", { token: "t", project: "p", room: "r", session: "s", incarnation: 1 }),
    { code: "invalid_state" },
  );
  connected();
  await first;
  await assert.rejects(session.setSource("mic", true), { code: "forbidden" });
  assert.equal(session.getSnapshot().error?.code, "forbidden");
});

test("leaving during pending activation cannot join afterward", async () => {
  let connected: () => void = () => {};
  let joins = 0;
  const call: any = {
    state: "idle",
    connect: () => new Promise<void>((resolve) => (connected = resolve)),
    async join() {
      joins++;
      this.onStateChange("joined");
    },
    async leave() {
      this.onStateChange("closed");
    },
  };
  const session = new MeetingSession(call);
  const joining = session.join("ws://fake", {
    token: "t",
    project: "p",
    room: "r",
    session: "s",
    incarnation: 1,
  });
  await session.leave();
  connected();
  await assert.rejects(joining, { code: "activation_cancelled" });
  assert.equal(joins, 0);
  assert.equal(session.getSnapshot().state, "closed");
});
