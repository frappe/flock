---
status: proposed
---

# Give apps one Call object, built around participants

The browser SDK exposes the media server instead of a call. An app first chooses between `Call` and `MeetingSession`. To draw one camera it matches participants, publications and remote tracks by `producerId`. To reconnect it sets a grant function before it knows the room, so the React and Vue examples keep the identity in a module global. Suite, the main consumer, skips the Vue package, writes its own types for the SDK, and plays audio, measures tiles and counts demand revisions itself.

While the SDK is alpha, replace the public API. The [specification](../specs/sdk-call-api.md) has the behaviour.

## Decisions

- **One `Call` class.** It has an immutable `snapshot` with `subscribe()` for state, `on()` for things that happen once, and actions grouped by feature: `call.mic.mute()`, `call.chat.send()`. `MeetingSession` goes away. One core shared by React and Vue, from [ADR 0008](0008-framework-sdks.md), stays.
- **Participants carry their media.** `participant.camera.track`, `participant.mic.muted` and `participant.isSpeaking` replace the separate lists. `participant.id` is the Participant Connection and `participant.userId` is the Subject. The glossary terms stay in the server, the wire protocol and the specs.
- **`join({ getGrant })` takes one grant function** for joining, renewing and reconnecting. A call always renews and reconnects. Apps no longer compare project, room, session and incarnation; the SDK already rejects a grant that changes them.
- **One `status`:** `idle`, `joining`, `waiting`, `joined`, `reconnecting`, `ended`, with an `endReason`.
- **Devices work before the call.** `camera.enable()` before `join()` opens the camera locally, and joining publishes it. This replaces `preview()`. Nothing leaves the browser before the user is admitted.
- **The SDK plays remote audio.** Apps that mix their own set `playAudio: false`.
- **`call.video.attach(element, participantId)`** connects an element, follows a replaced track and measures the element, so visible tiles get the right quality without producer IDs, layers or revisions. Those move to `call.advanced`.
- **React and Vue get the same small hooks**, such as `useParticipants()`, `useMic()` and `useChat()`. In Vue, a hook that returns several values returns one reactive object, so `mic.muted` works in scripts and templates.
- **`createGrant()` on the backend also picks the session.** Node and Python have the same methods and names, in each language's casing.
- **The Node server SDK becomes `@frappe/flock-server` with `FlockClient`.** The glossary uses Flock for the server side, and Python already has `FlockClient`. This adds a name to [ADR 0048](0048-sdk-npm-names.md).
- **`verifyWebhook()` returns the typed event or throws.** Today a failed check returns an object, which is truthy.

## Changes to earlier decisions

- **Reconnecting turns the mic and camera back on by default.** The [lifecycle specification](../specs/stability-sdk-lifecycle.md) requires `recapture: true` as explicit consent. In the new API the consent is the user turning the device on in this call. Only devices that were on when the connection dropped return, a muted mic returns muted, and a screen share never returns. `resumeDevices: false` opts out. The consent ends with the call, so it cannot reach another room.
- **Every grant names its signaling URL, and apps never pass one.** Since [ADR 0063](0063-control-and-media-nodes.md) a grant names it only when Flock has several Media Nodes. A single host now returns it too, from `FLOCK_SIGNALING_URL`. To proxy signaling, an operator points that setting at the proxy.
- **The server SDKs are MIT.** This amends [ADR 0047](0047-sdk-mit-license.md), which covered only the browser SDK. App backends install these packages too, and AGPL would keep closed-source apps from using them. The gateway, Control and the workers stay AGPL.

## Rejected

- **Renaming within the current classes:** the two classes and the separate lists are the problem, not only their names.
- **A built-in grant endpoint helper:** it would fix an HTTP format, and apps like Suite already have an API client.
- **UI components for plain TypeScript:** a third UI kit to maintain.
- **Keeping the old API as a compatibility layer:** there are few consumers and the packages are alpha. Suite moves in the same release.

## Consequences

- Every consumer changes its code. Suite's call screen is the largest.
- Developers see `userId` where the glossary says Subject. The specification maps the names.
- `@frappe/flock-server` is easy to confuse with the private gateway package `@flock/server`.
