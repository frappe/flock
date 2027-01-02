# SDK reference

Finch is the browser SDK. `@frappe/finch` holds all media, signaling and recovery logic. `@frappe/finch-react` and `@frappe/finch-vue` provide thin bindings over the same `MeetingSession` plus optional ready-made UI components under `/ui` and `/style.css`. [Install the SDK](README.md#install-the-sdk) explains how to get the packages.

> This page describes the old classes in `@frappe/finch/legacy`, which React and Vue still use. `@frappe/finch` exports the new `Call`, described in the [Call API specification](../specs/sdk-call-api.md). The old classes will be removed.

Two levels of API:

- **`Call`**: one participant attachment with callbacks. Use it directly for custom UIs without a framework.
- **`MeetingSession`**: wraps a `Call` and keeps an immutable snapshot (participants, tracks, state, errors) that frameworks subscribe to. The React and Vue bindings use this.

Both are safe to import during server-side rendering. They touch browser APIs only when you call a method.

## `Call`

```ts
import { Call, AuthorizationError, FinchError } from "@frappe/finch/legacy";

const call = new Call({ /* options, see below */ });
```

### Options

| Option | Type | Default | Notes |
| --- | --- | --- | --- |
| `iceTransportPolicy` | `"all" \| "relay"` | `"all"` | `"relay"` forces TURN; join fails with `turn_unavailable` when no relay is configured |
| `turnTransport` | `"udp" \| "tcp" \| "tls"` | all offered | Keeps only TURN URLs of this transport (`tls` selects `turns:` URLs) |
| `deviceStorage` | `{get(source), set(source, deviceId)}` | none | Remembers the chosen mic/camera between sessions, for example in `localStorage` |
| `videoCodec` | `"auto" \| "vp9" \| "av1" \| "h264" \| "vp8"` | `"auto"` | Preferred video codec. Uses VP8 when the browser or the room can't use it |
| `onRtpSender` | `(sender: RTCRtpSender, {source}) => void` | none | Runs for each new sender before any media is sent, again after a reconnect or republish. See [Transforming media](#transforming-media) |
| `onRtpReceiver` | `(receiver: RTCRtpReceiver, {producerId, kind, connection}) => void` | none | Runs for each new receiver before any media arrives, again after a reconnect or resubscribe |
| `recovery.freshGrant` | `(reason: "reconnect" \| "renew", signal?) => Promise<JoinGrant>` | none | Enables automatic renewal and reconnection. Must return a **new** grant from your backend for the same session each time. If the grant has a `signaling_url`, Finch reconnects to it |
| `recovery.recapture` | boolean | `false` | Consent to reacquire mic/camera after a reconnect. Screen share is never recaptured |
| `recovery.reconnectBudgetMs` | positive integer | 90,000 | Deadline for one recovery attempt |

Without `recovery`, a call ends when its grant's authority expires (at most five minutes) or when signaling drops. Set `recovery` for any call that can run longer than the grant TTL. See [SDK lifecycle and authority](../specs/stability-sdk-lifecycle.md) for the full recovery and renewal contract.

### Transforming media

Use `onRtpSender` and `onRtpReceiver` to attach your own `RTCRtpScriptTransform`, for example to encrypt media end to end. Finch and the gateway only forward the result and know nothing about keys.

```ts
const call = new Call({
  videoCodec: "vp9",
  onRtpSender: (sender, {source}) => { sender.transform = new RTCRtpScriptTransform(worker, {side: "send", source}); },
  onRtpReceiver: (receiver, {producerId}) => { receiver.transform = new RTCRtpScriptTransform(worker, {side: "receive", producerId}); },
});
```

- Attach the transform before the hook returns. If `onRtpSender` throws or returns a promise, `publish()` rejects and that track is not sent.
- If `onRtpReceiver` throws or returns a promise, only that track fails. Finch tries three times, then reports the error to `onError`. If a key is missing, attach the transform anyway and drop frames until the key arrives.
- Video that decodes nothing for a few seconds makes Finch resubscribe, so the hook can run again for the same `producerId`.
- Encrypted video works with VP8 and VP9. In Chrome, AV1 and H264 gave no video when whole frames were encrypted.
- Captions, transcription and recording can't read encrypted media, so turn them off for those calls.
- Encrypt chat and room data yourself before sending them. Names, presence and audio levels stay visible to Flock.

### Lifecycle

| Method | Notes |
| --- | --- |
| `connect(url)` | Opens the signaling WebSocket (`wss://your-app/signal`). Waits up to 10 seconds. State becomes `connected` |
| `join(grant)` | Presents the grant. Waits in the lobby when the room requires it, then joins. Retries `room_busy` within a 3-second budget. State becomes `joined`. With `recovery` set, `join` waits for a connection lost while joining: up to 65 seconds to resume it, then up to `reconnectBudgetMs` to recover with a fresh grant |
| `leave()` | Releases media and the connection, cancels recovery. State becomes `closed`. Safe to call in any state |
| `renew()` | Renews authority now with `recovery.freshGrant`. Normally automatic |
| `state` | `"idle" \| "connected" \| "joined" \| "closed"` |

Call `join` within 10 seconds of `connect`, or the gateway closes the socket. After `leave()` (state `closed`) you can `connect` and `join` again with a fresh grant.

A Subject + endpoint pair can have one live connection. A second join with the same pair replaces the first, which closes with `attachment_replaced`. The endpoint defaults to the Subject, so issue a distinct `endpoint` per tab or device if one user may join twice.

### Publishing media

All publishing requires state `joined` and the matching grant action.

| Method | Returns | Notes |
| --- | --- | --- |
| `publishMic()`, `publishCamera()`, `publishScreen()` | `Promise<MediaStreamTrack>` | Captures and publishes. Shortcuts for `publish("mic" \| "camera" \| "screen")` |
| `publish(source, deviceId?)` | `Promise<MediaStreamTrack>` | Concurrent calls for the same source share one capture |
| `unpublish(source)` | `Promise<void>` | Stops the track and the server Producer |
| `replaceInput("mic" \| "camera", deviceId)` | `Promise<MediaStreamTrack>` | Switches device without republishing |
| `preview("mic" \| "camera", deviceId?)` | `Promise<MediaStreamTrack>` | Captures before joining, including while waiting in the lobby. Publishing later reuses this exact track |
| `releasePreview()` | `void` | Stops preview tracks |
| `devices()` | `Promise<MediaDeviceInfo[]>` | `navigator.mediaDevices.enumerateDevices()` |
| `localTracks()` | record of live local tracks | Also delivered by `onLocalTracks` |
| `setProcessor("mic" \| "camera", processor \| undefined)` | `Promise<void>` | Inserts your own track processor (for example background blur). It must return a live track of the same kind. A failing processor falls back to the raw track and fires `onProcessorError` |

No capture happens until you call one of these methods.

### Receiving media

| Callback | Arguments | Notes |
| --- | --- | --- |
| `onTrack` | `(track, producerId, connection?)` | A remote track is ready to play. Attach it to an `<audio>`/`<video>` element |
| `onTrackClosed` | `(producerId)` | Remove the element. When a screen share changes codec, `onTrack` comes first with the new `producerId`; attach that track to the same element to avoid a blank |
| `onPublications` | `(RemotePublication[])` | Everything announced in the room: `{id, kind, source?, connection?}` |
| `onParticipants` | `(Participant[])` | `{connection, subject, name?, role?, local?}` |
| `onParticipantDelta` | `({cursor, participant?, removed?, reset?})` | Incremental roster changes for large rooms |

Subscription is automatic when the grant has `subscribe`. For large rooms, the gateway forwards video for at most `visibleCameraLimit` cameras (default 16). Tell it which ones are on screen with `setReceiverDemand(revision, {visible, pins?})` or `setPins(pins)`. Use `participants()` (an async generator yielding pages of 64) to read a large roster without copying it into UI state on every change. `rosterCount` holds the latest member count.

Browsers can block autoplay with sound. Start playback from a user gesture, or let `attachTrack` (below) handle retries.

### Errors and state callbacks

| Callback | Notes |
| --- | --- |
| `onStateChange(state)` | Every state transition |
| `onError(error)` | Asynchronous failures that are not the result of a method call, including the reason a call was closed |
| `onRecoveryChange(state)` | `"recovering"`, `"media_pending"`, `"exhausted"`, `"authority_required"` or `undefined`. `undefined` means the call is working again: signaling resumed, or media is connected after `"media_pending"` |
| `onMediaHealth(rows)` | Per-Producer/Consumer health. `mediaHealth()` returns the same data on demand |
| `onProcessorError({code, source, cause})` | A media processor failed |

Methods reject, and callbacks receive, one of two error classes. Both have a string `code`:

- `AuthorizationError`: the grant or the participant's authority was refused or ended (for example `grant_expired`, `removed`, `session_ended`). Retrying with the same grant cannot succeed. Get a new grant, or tell the user.
- `FinchError`: everything else (for example `invalid_state`, `request_timeout`, `room_full`, `rate_limited`).

See [Errors and limits](errors-and-limits.md#sdk-and-signaling-codes) for the codes and what to do about each.

### Lobby and moderation

`join()` handles the waiting room for you. `admission` and `onAdmission` report `{status: "waiting" | "admitted" | "denied", role}`. Hosts and cohosts can call:

| Method | Notes |
| --- | --- |
| `lobbySnapshot()` | `{role, waiting: LobbyEntry[]}`. `onLobbyChanged` fires when it should be read again |
| `decideLobby("admit" \| "deny", entries)`, `admitAll()` | Decide waiting entries. `decideLobby` takes 1 to 100 entries; `admitAll` has no limit |
| `moderateParticipant(subject, "remove_participant" \| "ban_subject")` | Remove or ban a Subject |
| `setRole(subject, "member" \| "cohost")` | Change a role during the call |

### Chat, hands, reactions and polls

State arrives in `daily` and `onDaily`: `{messages, hands, reactions, polls, pinned}`. Methods: `sendChat(text)`, `setHand(raised, connection?)`, `react(emoji)` (one of `REACTION_EMOJI`: 👍 👏 ❤️ 😂 🎉), and for hosts `createPoll(question, options)`, `closePoll(id)`, `pinChat(messageId | null)`. Anyone can `votePoll(id, optionIndex)`. This state lives on the gateway for the session and is not stored durably. [Limits](errors-and-limits.md#limits) lists sizes and rates.

On one `Call`, identical consecutive submissions share a pending request for chat, polls, hand changes, captions, capture, lobby decisions and moderation. You can send the same chat text again after the first send settles. Reactions are independent. Creating a poll with the same question and ordered options as your own open poll returns that poll. Close it before asking the same question again.

### Room data

`call.roomData` is a small shared key-value and append log for the room (for example a shared notes list or a "ready" flag). It needs the grant actions `read_data` (read), `send_data` (write) and `manage_data` (configure channels; host or cohost only).

```ts
await call.roomData.configure("notes", { mode: "append", write: "all", history: 50 });
await call.roomData.write({ channel: "notes", value: "Ship it" });
call.roomData.onChange = (state) => render(state.channels);
```

Channel `mode` is `"append"` (log) or `"state"` (one entry per `key`) and cannot change later. `write` is `"all"`, `"host"` or `"self"`. Guests can write only when the channel sets `guestWrite: true`. See [ADR 0022](../adr/0022-room-data.md).

### Diagnostics

| Method | Returns |
| --- | --- |
| `inboundStats()` | Per-Consumer packets, bytes, decoded frames and audio energy. Use increasing counters, not a "connected" state, as proof media is flowing |
| `selectedCandidates()` | The selected ICE candidate pairs (direct or relayed) |
| `mediaInventory()` | This connection's server-side Producers and Consumers |
| `restartIce()` | Restarts ICE on the current transports |
| `exportDiagnostics()`, `createProblemReport()` | Redacted JSON for a user-initiated problem report. `createProblemReport()` output is capped at 32 KiB. Its `receiveOfferRejections` lists recent receive offers the browser rejected, classified by whether the new consumer's mid or SSRC matched a live one |

## `MeetingSession`

```ts
import { MeetingSession } from "@frappe/finch/legacy";

const session = new MeetingSession({ recovery: { freshGrant, recapture: true } });
const stop = session.subscribe(() => render(session.getSnapshot()));
await session.join("wss://your-app.example/signal", grant);
await session.setSource("mic", true);
await session.setSource("camera", true);
```

The constructor takes `Call` options (or an existing `Call`). `subscribe(listener)` returns an unsubscribe function. `getSnapshot()` returns the current immutable `MeetingSnapshot`:

| Field | Notes |
| --- | --- |
| `state` | Same as `Call.state` |
| `participants`, `publications` | Roster and announced publications |
| `localTracks` | `{mic?, camera?, screen?}` |
| `remoteTracks` | `{id, track, connection?}[]` |
| `error` | Last error from any action or callback. Errors are also thrown from the failing method |
| `unreadChat` | Messages from other people since you joined, while chat is closed. Earlier history is not counted |
| `recovery`, `mediaHealth`, `admission`, `daily`, `roomData`, `sharedStage`, `visibleCameraLimit` | As on `Call` (`mediaHealth` omits volatile `packets` counters to avoid per-tick re-renders; call `session.mediaHealth()` for live packet counts) |

Methods mirror `Call`, with these differences:

| Method | Notes |
| --- | --- |
| `join(url, grant)` | `connect` + `join` in one call |
| `setSource(source, enabled, deviceId?)` | Publishes or unpublishes `"mic"`, `"camera"` or `"screen"` |
| `selectDevice(source, deviceId)` | Switches device; works before and during a call. While the source is off, it only remembers the device for the next time it turns on |
| `selectSpeaker(deviceId)` | Audio output, where the browser supports `setSinkId` (`speakerSupported`) |
| `reportError(error)` | Puts an error from your own code into the snapshot |
| `leave()` | Also clears the snapshot |

`attachTrack(element, track, onError)` (also exported) attaches a track to a media element, handles autoplay retries after user interaction, and returns a detach function.

## React

```tsx
import { MeetingProvider, MeetingSession, useMeeting, useTrack } from "@frappe/finch-react";
import { Meeting } from "@frappe/finch-react/ui";
import "@frappe/finch-react/style.css";

const session = new MeetingSession({ recovery: { freshGrant, recapture: true } });

function App() {
  const { snapshot } = useMeeting();
  return (
    <>
      <button
        disabled={!["idle", "closed"].includes(snapshot.state)}
        onClick={async () =>
          session.join(new URL("/signal", location.href.replace(/^http/, "ws")).href, await freshGrant())
            .catch(session.reportError)}
      >
        Join
      </button>
      <Meeting />
    </>
  );
}

export const root = (
  <MeetingProvider session={session}>
    <App />
  </MeetingProvider>
);
```

- `MeetingProvider` owns one session and calls `leave()` when it unmounts. Its `session` prop is read once.
- `useMeeting()` returns `{session, snapshot}` and re-renders on every snapshot change.
- `useMeetingSession()` returns the `MeetingSession` without subscribing to snapshot updates.
- `useMeetingSelector(selector, equals?)` subscribes only to the selected slice and skips re-renders while `equals(prev, next)` holds (default `Object.is`).
- `useTrack(track)` returns a ref for a `<video>` or `<audio>` element.
- `@frappe/finch-react/ui` exports `Meeting` (whole meeting view), `ParticipantTile`, `Track`, `Toolbar`, `DeviceChooser`, `Preview`, `DailyPanel` and `Notice`. Pass `strings` to translate labels (`defaultStrings` lists them).

Full example: [`examples/react-meeting`](../../examples/react-meeting/).

## Vue

```ts
import { createApp } from "vue";
import { createMeetingPlugin, MeetingSession } from "@frappe/finch-vue";
import "@frappe/finch-vue/style.css";
import App from "./App.vue";

const session = new MeetingSession({ recovery: { freshGrant, recapture: true } });
createApp(App).use(createMeetingPlugin(session)).mount("#app");
```

- `createMeetingPlugin(session)` provides the session app-wide and leaves when the app unmounts. `provideMeeting(session)` does the same for one component subtree.
- `useMeeting()` returns `{session, snapshot}`, where `snapshot` is a shallow ref.
- `useMeetingSession()` returns the `MeetingSession` without subscribing to snapshot updates.
- `useMeetingSelector(selector, equals?)` returns a reactive `ComputedRef` over the selected slice, retaining the previous value while `equals(prev, next)` holds (default `Object.is`).
- `useTrack(elementRef, trackRef)` attaches a track to an element ref.
- `@frappe/finch-vue/ui` exports the same components as `@frappe/finch-react/ui`.

Full example: [`examples/vue-meeting`](../../examples/vue-meeting/).

## Adaptive gallery delivery

React and Vue `Meeting` grids automatically request smaller camera layers for thumbnails. Unpinned cameras outside the viewport stop receiving video until their slots return. Audio and screen sharing continue. Hidden tabs keep pins and picture-in-picture video.

Set `<Meeting adaptiveDelivery={false} />` in React or `<Meeting :adaptive-delivery="false" />` in Vue to use the previous behavior or manage receiver demand yourself. An options object can set `debounceMs` (150 by default), `pauseWhenHidden` (true) or a lower `maxVisibleCameras` limit. Custom layouts using the core SDK retain explicit control. Use `session.setPins()` for pins while the grid manages subscriptions. Calling `session.setReceiverDemand()` hands control to the application until a new controller is created. Use a revision above the current one.

For custom grids, `session.createAdaptiveDelivery(options)` returns a controller. Register a stable slot with `controller.observe(producerId, element)` and call the returned cleanup on removal. Use `setOptions()` to change settings and `flush()` to apply pending measurements immediately. Call `dispose()` on unmount to restore default camera selection.

## Bundlers

The packages are standard ES modules and work with any bundler. `@frappe/finch` loads `mediasoup-client`, which has CommonJS dependencies, with a dynamic import when you first join. The Vite **dev server** does not pre-bundle it automatically, and `join` then fails with `Device is not a constructor`. Add it to `optimizeDeps`:

```js
// vite.config.js
export default {
  optimizeDeps: { include: ["mediasoup-client"] },
};
```

`vite build` does not need this.
