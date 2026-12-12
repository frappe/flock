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

test("onMediaHealth omits volatile packets from snapshot while session.mediaHealth() exposes live counters", () => {
  let live = [{ id: "p1", state: "healthy" as const, attempts: 0, packets: 10, expectedActivity: "active" as const }];
  const call: any = { state: "joined", mediaHealth: () => live };
  const session = new MeetingSession(call);
  let notifications = 0;
  session.subscribe(() => notifications++);

  call.onMediaHealth(live);
  assert.equal(notifications, 1);
  assert.equal("packets" in session.getSnapshot().mediaHealth[0], false);
  assert.equal(session.mediaHealth()[0].packets, 10);

  live = [{ id: "p1", state: "healthy", attempts: 0, packets: 20, expectedActivity: "active" }];
  call.onMediaHealth(live);
  live = [{ id: "p1", state: "healthy", attempts: 0, packets: 30, expectedActivity: "active" }];
  call.onMediaHealth(live);
  assert.equal(notifications, 1);
  assert.equal(session.mediaHealth()[0].packets, 30);

  call.onMediaHealth([{ id: "p1", state: "degraded", attempts: 0, packets: 30, expectedActivity: "active" }]);
  assert.equal(notifications, 2);

  call.onMediaHealth([{ id: "p1", state: "degraded", attempts: 1, packets: 30, expectedActivity: "active" }]);
  assert.equal(notifications, 3);

  call.onMediaHealth([{ id: "p1", state: "degraded", attempts: 1, packets: 30, expectedActivity: "unknown" }]);
  assert.equal(notifications, 4);
});

test("unrelated snapshot updates preserve strict referential equality on untouched slices", () => {
  const track = Object.assign(new EventTarget(), { kind: "video" });
  const call: any = { state: "joined" };
  const session = new MeetingSession(call);
  call.onParticipants([{ connection: "c1", subject: "alice" }]);
  call.onLocalTracks({ camera: track });
  call.onTrack(track, "pub-1", "c1");
  call.onPublications([{ id: "pub-1", connection: "c1", kind: "video" }]);

  const before = session.getSnapshot();
  call.onDaily({
    messages: [{ id: "m1", connection: "c1", subject: "alice", text: "hi", at: 1 }],
    hands: [],
    reactions: [],
    polls: [],
    pinned: null,
  });
  call.onCaptions({ status: "on", captions: [] });
  call.onError(new AuthorizationError("forbidden", "Denied"));

  const after = session.getSnapshot();
  assert.equal(after.participants, before.participants);
  assert.equal(after.localTracks, before.localTracks);
  assert.equal(after.remoteTracks, before.remoteTracks);
  assert.equal(after.publications, before.publications);
  assert.equal(after.unreadChat, 1);
});

test("remote closure removes the navigator.mediaDevices devicechange listener", async () => {
  const added = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const mediaDevices = {
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      const set = added.get(type) ?? new Set();
      set.add(listener);
      added.set(type, set);
    },
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      added.get(type)?.delete(listener);
    },
  };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { mediaDevices },
  });
  try {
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
    await session.join("ws://fake", { token: "t", project: "p", room: "r", session: "s", incarnation: 1 });
    assert.equal(added.get("devicechange")?.size, 1);
    call.onStateChange("closed");
    assert.equal(added.get("devicechange")?.size, 0);
    call.onStateChange("joined");
    assert.equal(added.get("devicechange")?.size, 1);
    await session.leave();
    assert.equal(added.get("devicechange")?.size, 0);
  } finally {
    if (previousDescriptor) Object.defineProperty(globalThis, "navigator", previousDescriptor);
    else delete (globalThis as Record<string, unknown>).navigator;
  }
});
