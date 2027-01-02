import { test } from "node:test";
import assert from "node:assert/strict";
import { MeetingSession, AuthorizationError, DEFAULT_VISIBLE_CAMERA_LIMIT, type SessionCall } from "@frappe/finch/legacy";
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
test("a pending join shares identical clicks, rejects another activation and an operation failure stays visible", async () => {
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
  assert.equal(session.join("ws://fake", {token:"t",project:"p",room:"r",session:"s",incarnation:1}), first);
  await assert.rejects(
    session.join("ws://fake", { token: "other", project: "p", room: "r", session: "s", incarnation: 1 }),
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
  assert.deepEqual([notifications, "packets" in session.getSnapshot().mediaHealth[0], session.mediaHealth()[0].packets], [1, false, 10]);

  call.onMediaHealth(live = [{ id: "p1", state: "healthy", attempts: 0, packets: 20, expectedActivity: "active" }]);
  call.onMediaHealth(live = [{ id: "p1", state: "healthy", attempts: 0, packets: 30, expectedActivity: "active" }]);
  assert.deepEqual([notifications, session.mediaHealth()[0].packets], [1, 30]);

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
  call.onDaily({ messages: [{ id: "m1", connection: "c1", subject: "alice", text: "hi", at: 1 }], hands: [], reactions: [], polls: [], pinned: null });
  call.onCaptions({ status: "on", captions: [] });
  call.onError(new AuthorizationError("forbidden", "Denied"));

  const after = session.getSnapshot();
  assert.deepEqual(
    [after.participants === before.participants, after.localTracks === before.localTracks, after.remoteTracks === before.remoteTracks, after.publications === before.publications, after.unreadChat],
    [true, true, true, true, 1],
  );
});

test("remote closure removes the navigator.mediaDevices devicechange listener", async () => {
  const added = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const mediaDevices = {
    addEventListener(type: string, fn: EventListenerOrEventListenerObject) { (added.get(type) ?? added.set(type, new Set()).get(type)!).add(fn); },
    removeEventListener(type: string, fn: EventListenerOrEventListenerObject) { added.get(type)?.delete(fn); },
  };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices } });
  try {
    const call: any = {
      state: "idle",
      async connect() { this.onStateChange(this.state = "connected"); },
      async join() { this.onStateChange(this.state = "joined"); },
      async leave() { this.onStateChange(this.state = "closed"); },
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

test("setMuted updates mutedSources with structural sharing, clears on unpublish/leave, and reflects remote paused", async () => {
  const calls: Array<[string, boolean]> = [];
  const call: any = {
    state: "joined", async unpublish() {}, async leave() { this.onStateChange("closed"); },
    async setMuted(source: "mic" | "camera", muted: boolean) { calls.push([source, muted]); return muted; },
  };
  const session = new MeetingSession(call);
  assert.deepEqual(session.getSnapshot().mutedSources, {});
  await session.setMuted("mic", true); const afterMute = session.getSnapshot().mutedSources;
  assert.deepEqual([calls, afterMute.mic], [[["mic", true]], true]);
  await session.setMuted("mic", true); assert.equal(session.getSnapshot().mutedSources, afterMute);
  call.onPublications([{ id: "p1", kind: "audio", connection: "c1", source: "mic", paused: true }]);
  assert.deepEqual([session.getSnapshot().publications[0]?.paused, session.getSnapshot().mutedSources === afterMute], [true, true]);
  await session.setSource("mic", false); assert.deepEqual(session.getSnapshot().mutedSources, {});
  await session.setMuted("camera", true); assert.equal(session.getSnapshot().mutedSources.camera, true);
  await session.leave(); assert.deepEqual(session.getSnapshot().mutedSources, {});
});
test("setMuted throws unsupported when call.setMuted is absent", async () => {
  const session = new MeetingSession({ state: "joined" } as never);
  await assert.rejects(session.setMuted("mic", true), { code: "unsupported" });
  assert.deepEqual(session.getSnapshot().mutedSources, {});
});
test("setMuted syncs mutedSources from call.isMuted even when the RPC rejects", async () => {
  const muted = new Set<"mic" | "camera">();
  const session = new MeetingSession({
    state: "joined", isMuted: (s: "mic" | "camera") => muted.has(s),
    async setMuted(s: "mic" | "camera", m: boolean) { if (m) muted.add(s); else muted.delete(s); if (!m) throw new Error("rpc_failed"); return m; },
  } as any);
  await session.setMuted("mic", true); assert.equal(session.getSnapshot().mutedSources.mic, true);
  await assert.rejects(session.setMuted("mic", false), /rpc_failed/);
  assert.equal(session.getSnapshot().mutedSources.mic, undefined);
});

test("activeSpeakers and connectionQuality preserve referential identity and reset on leave/close", async () => {
  const call: Partial<SessionCall> = { state: "joined", async leave() { call.onStateChange?.("closed"); } };
  const session = new MeetingSession(call as SessionCall);
  assert.deepEqual([session.getSnapshot().activeSpeakers, session.getSnapshot().connectionQuality], [[], { quality: "unknown", score: 0 }]);
  let n = 0; session.subscribe(() => n++);
  call.onActiveSpeakers?.([{ connection: "c1", producerId: "a1" }]);
  const snap1 = session.getSnapshot();
  assert.deepEqual([n, snap1.activeSpeakers], [1, [{ connection: "c1", producerId: "a1" }]]);
  call.onActiveSpeakers?.([{ connection: "c1", producerId: "a1" }]);
  assert.deepEqual([n, session.getSnapshot().activeSpeakers === snap1.activeSpeakers], [1, true]);
  call.onConnectionQuality?.({ quality: "good", score: 3 });
  const snap2 = session.getSnapshot();
  assert.deepEqual([n, snap2.connectionQuality, snap2.activeSpeakers === snap1.activeSpeakers], [2, { quality: "good", score: 3 }, true]);
  call.onConnectionQuality?.({ quality: "good", score: 3 });
  assert.deepEqual([n, session.getSnapshot().connectionQuality === snap2.connectionQuality], [2, true]);
  await session.leave();
  assert.deepEqual([session.getSnapshot().activeSpeakers, session.getSnapshot().connectionQuality], [[], { quality: "unknown", score: 0 }]);
});
test("clearError resets error and is a no-op when no error is set", () => {
  const call: Partial<SessionCall> = { state: "joined" };
  const session = new MeetingSession(call as SessionCall);
  let n = 0; session.subscribe(() => n++);
  session.clearError(); assert.equal(n, 0);
  call.onError?.(new AuthorizationError("forbidden", "Denied"));
  assert.deepEqual([n, session.getSnapshot().error?.code], [1, "forbidden"]);
  session.clearError(); assert.deepEqual([n, session.getSnapshot().error], [2, undefined]);
  session.clearError(); assert.equal(n, 2);
});
test("devices() returns empty array when navigator or mediaDevices is unavailable (SSR)", async () => {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: undefined });
  try { assert.deepEqual(await new MeetingSession({ state: "idle" } as never).devices(), []); }
  finally { if (prev) Object.defineProperty(globalThis, "navigator", prev); else delete (globalThis as Record<string, unknown>).navigator; }
});

test("leaving while the grant is pending allows joining again, and the old join cannot disturb the new one", async () => {
  const joins: string[] = [];
  let leaves = 0;
  const call: any = {
    state: "idle",
    async connect() {},
    async join(grant: { token: string }) { joins.push(grant.token); this.onStateChange("joined"); },
    async leave() { leaves++; this.onStateChange("closed"); },
  };
  const session = new MeetingSession(call);
  const grant = { token: "new", project: "p", room: "r", session: "s", incarnation: 1 };
  const old = Promise.withResolvers<typeof grant>();
  const first = session.join("ws://fake", old.promise);
  await session.leave();
  await session.join("ws://fake", grant);
  old.resolve({ ...grant, token: "old" });
  await assert.rejects(first, { code: "activation_cancelled" });
  assert.deepEqual(joins, ["new"]);
  assert.equal(leaves, 1);
  assert.equal(session.getSnapshot().state, "joined");
});

test("a subscriber that throws does not stop other subscribers or leaving", async t => {
  const call: any = { state: "idle", left: false, async leave() { this.left = true; this.onStateChange("closed"); } };
  const session = new MeetingSession(call);
  const reported: Array<() => void> = [];
  t.mock.method(globalThis, "queueMicrotask", (report: () => void) => { reported.push(report); });
  let updates = 0;
  session.subscribe(() => { throw new Error("broken subscriber"); });
  session.subscribe(() => updates++);
  await session.leave();
  assert.equal(call.left, true);
  assert.equal(session.getSnapshot().state, "closed");
  assert.ok(updates > 0);
  assert.throws(() => reported[0]!(), /broken subscriber/);
});

test("unread chat counts only new messages from other people", async () => {
  const call: any = {
    state: "idle",
    async connect() {},
    async join() {
      say("old-1", "bob");
      this.onParticipants([{ connection: "c1", subject: "me", local: true }]);
      this.onStateChange("joined");
    },
    async leave() { this.onStateChange("closed"); },
  };
  let messages: Array<{ id: string; connection: string; subject: string; text: string; time: number }> = [];
  const show = (next: typeof messages) => call.onDaily({ messages: next, hands: [], reactions: [], polls: [], pinned: null });
  const say = (id: string, subject: string) => show(messages = [...messages, { id, connection: subject, subject, text: id, time: 1 }]);
  const session = new MeetingSession(call);
  const unread = () => session.getSnapshot().unreadChat;
  await session.join("ws://fake", { token: "t", project: "p", room: "r", session: "s", incarnation: 1 });
  assert.equal(unread(), 0);
  say("mine", "me");
  assert.equal(unread(), 0);
  say("new-1", "bob");
  assert.equal(unread(), 1);
  show([]);
  call.onStateChange("closed");
  call.onRecoveryChange("recovering");
  assert.equal(unread(), 1);
  say("missed", "bob");
  call.onStateChange("joined");
  assert.equal(unread(), 2);
  session.setChatOpen(true);
  say("read", "bob");
  session.setChatOpen(false);
  assert.equal(unread(), 0);
});
