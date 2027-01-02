# SDK reference

Finch is the browser SDK. `@frappe/finch` holds all media, signaling and recovery logic. `@frappe/finch-react` and `@frappe/finch-vue` provide thin bindings over the same `Call` plus optional ready-made UI components under `/ui` and `/style.css`. [Install the SDK](README.md#install-the-sdk) explains how to get the packages.

Apps work with one object, `Call`. It holds the media, the people and the state of a call. It is safe to create during server-side rendering, because it touches browser APIs only when you call a method.

The [Call API specification](../specs/sdk-call-api.md) has the exact rules, and a table from the old names to the new ones. All types are in [`types.ts`](../../packages/core/src/call/types.ts).

## `Call`

```ts
import { Call } from "@frappe/finch";

const call = new Call();
call.subscribe(() => render(call.snapshot));
await call.join({ getGrant, mic: true, camera: true });
```

### Joining and leaving

| Method | Notes |
| --- | --- |
| `join({ getGrant, mic?, camera?, resumeDevices? })` | Resolves once the user is in the call, also after a wait in the lobby. A camera or mic that cannot open does not fail the join |
| `leave()` | Turns devices off and ends the call. Safe to call in any state. Afterwards you can `join()` again |

`getGrant({ reason, clientId, signal })` asks your backend for a [grant](grant-flow.md) and returns it unchanged. The SDK calls it for `"join"`, `"renew"` and `"reconnect"`:

```ts
const room = "standup";

async function getGrant({ clientId, signal }: GrantRequest): Promise<JoinGrant> {
  const response = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, clientId }),
    signal,
  });
  if (response.status === 403) throw new CallError("access_denied", "You cannot join this call");
  if (!response.ok) throw new Error(`Grant request failed with ${response.status}`);
  return response.json();
}
```

- Return a new grant each time, for the room the user joined. Do not read the room again from an input field.
- Pass `clientId` to your backend and use it as the grant's `endpoint`, so one user can join from two tabs.
- Throw `CallError("access_denied")` to stop at once. The SDK retries any other failure while it renews or reconnects.
- The grant names the signaling URL, so you never pass one.

The SDK renews the grant and reconnects by itself. After a reconnect, the mic and camera return only if they were on, and a muted mic stays muted. `resumeDevices: false` keeps them off. Screen sharing never restarts by itself.

### State

`call.snapshot` is immutable, and parts that did not change keep their identity. `call.subscribe(listener)` runs after each change and returns a function that stops it.

| Field | Notes |
| --- | --- |
| `status` | `"idle"`, `"joining"`, `"waiting"` (in the lobby), `"joined"`, `"reconnecting"` or `"ended"` |
| `endReason` | Why the call ended, for example `"left"`, `"removed"` or `"connection_lost"` |
| `error` | The last failure. `call.clearError()` removes it |
| `can` | What this user may do, for example `can.screen` or `can.moderate` |
| `participants`, `localParticipant`, `participantCount` | Each has `id`, `userId`, `name`, `role`, `isLocal`, `isSpeaking`, `handRaised`, `mic`, `camera` and `screen` |
| `mic`, `camera`, `screen`, `speaker`, `devices` | Local devices, including their errors |
| `chat`, `hands`, `reactions`, `polls`, `lobby`, `captions`, `recording`, `data` | One per feature |
| `connection` | `quality`, and `isRestoringMedia` after a reconnect |
| `activeSpeakerIds`, `pinnedIds`, `stage` | For layouts |

`call.on(event, listener)` reports things that happen once: `statusChanged`, `ended`, `error`, `participantJoined`, `participantLeft`, `chatMessage`, `reaction` and `processorFailed`. It also returns a function that stops it.

### Mic, camera and screen

| Method | Notes |
| --- | --- |
| `mic.toggleMute()`, `camera.toggle()` | What the buttons should do |
| `mic.mute()`, `mic.unmute()` | Muting keeps the device open, so unmuting is instant |
| `mic.enable()`, `mic.disable()`, `camera.enable()`, `camera.disable()` | Opens or releases the device. Before `join()` this is the preview |
| `mic.setDevice(id)`, `camera.setDevice(id)`, `speaker.setDevice(id)` | Switches a device that is on. Otherwise only remembers the choice |
| `mic.setProcessor(processor)`, `camera.setProcessor(processor)` | Puts your own track processor in between, for example background blur. `null` removes it |
| `screen.start({ optimizeFor? })`, `screen.stop()` | `optimizeFor` is `"text"` (default) or `"motion"` |
| `devices.refresh()` | Reads the device list again into `snapshot.devices` |

### Showing video and playing audio

```ts
const detach = call.video.attach(videoElement, participant.id);
call.video.attach(screenElement, participant.id, "screen");
call.video.attach(previewElement, ME);
```

- `attach()` keeps the element on the right track and asks for a quality that fits its size. Keep the element mounted while the camera is enabled.
- `ME` is exported from the package and stands for the local user, also before the call.
- `video.pin(id)` keeps a camera coming when it is off screen.
- The SDK plays audio. When the browser blocks it, `snapshot.speaker.blocked` is true. Call `speaker.resume()` from a click. Set `playAudio: false` to play the tracks yourself.

### Chat, hands, reactions and polls

| Method | Notes |
| --- | --- |
| `chat.send(text)`, `chat.pin(messageId)`, `chat.unpin()` | Hosts and cohosts pin |
| `chat.markRead()` | Resets `snapshot.chat.unreadCount` |
| `hands.raise()`, `hands.lower(participantId?)` | Without an ID, lowers your own hand |
| `reactions.send(emoji)` | One of `REACTION_EMOJI`: 👍 👏 ❤️ 😂 🎉 |
| `polls.create({ question, options })`, `polls.vote(pollId, optionIndex)`, `polls.close(pollId)` | |

This state lives on the gateway for the session and is not stored. [Limits](errors-and-limits.md#limits) lists sizes and rates.

### Lobby and moderation

Hosts and cohosts see the people who wait in `snapshot.lobby`.

| Method | Notes |
| --- | --- |
| `lobby.admit(entries)`, `lobby.deny(entries)`, `lobby.admitAll()` | Takes one entry or a list |
| `moderation.remove(userId)`, `moderation.ban(userId)` | Removes a user, or also keeps them out |
| `moderation.setRole(userId, "member" \| "cohost")` | Changes a role during the call |

### Captions and recording

`captions.enable()` and `captions.disable()` control captions for this user, and `snapshot.captions.lines` has the text. `recording.start({ video, transcription })` and `recording.stop()` control the recording of the room, and `snapshot.recording` describes it for everyone.

### Room data

`call.data` is a small shared store for the room, for example for shared notes or a "ready" flag. It needs the grant actions `read_data` (read), `send_data` (write) and `manage_data` (configure channels, host or cohost only).

```ts
await call.data.configure("notes", { mode: "append", write: "all", history: 50 });
await call.data.write("notes", "Ship it");
const notes = call.snapshot.data.notes?.entries ?? [];
```

A channel's `mode` is `"append"` (a log) or `"state"` (one entry per `key`) and cannot change later. `write` is `"all"`, `"host"` or `"self"`. Guests can write only when the channel sets `guestWrite: true`. `data.remove(channel, key)` removes an entry. See [ADR 0022](../adr/0022-room-data.md).

### Errors

Everything the SDK throws is a `CallError`:

- `code` is one of a fixed list, such as `"permission_denied"` or `"capacity_reached"`.
- `detail` is the original code from the server, which says more.
- `retryable` says whether trying again can help.

You can ignore the promise of any action, because its failure also goes to `snapshot.error` and the `error` event. See [Errors and limits](errors-and-limits.md#sdk-and-signaling-codes).

### Options

| Option | Default | Notes |
| --- | --- | --- |
| `clientId` | random | Identifies this browser tab or device |
| `deviceStorage` | none | `{ get(source), set(source, deviceId) }` remembers chosen devices, for example in `localStorage` |
| `playAudio` | `true` | Whether the SDK plays remote audio |
| `maxCameras` | the server's limit | How many cameras to receive at once |
| `pauseVideoWhenHidden` | `true` | Stops receiving video while the tab is hidden |
| `relay` | `"auto"` | `"udp"`, `"tcp"` or `"tls"` forces media through TURN with that transport |
| `videoCodec` | `"auto"` | `"vp9"`, `"av1"`, `"h264"` or `"vp8"`. Uses VP8 when the browser or the room cannot use it |
| `audioPacketMs` | the browser's | `20`, `40` or `60` |
| `requestTimeoutMs`, `reconnectTimeoutMs` | 10,000 and 90,000 | How long to wait for one request, and for a reconnect |
| `onRtpSender`, `onRtpReceiver` | none | See [Transforming media](#transforming-media) |

### Transforming media

Use `onRtpSender` and `onRtpReceiver` to attach your own `RTCRtpScriptTransform`, for example to encrypt media end to end. Finch and the gateway only forward the result and know nothing about keys.

```ts
const call = new Call({
  videoCodec: "vp9",
  onRtpSender: (sender, { source }) => {
    sender.transform = new RTCRtpScriptTransform(worker, { side: "send", source });
  },
  onRtpReceiver: (receiver, { participantId, source }) => {
    receiver.transform = new RTCRtpScriptTransform(worker, { side: "receive", participantId, source });
  },
});
```

- Both run before any media flows, and again after a reconnect.
- Attach the transform before the hook returns. If `onRtpSender` throws or returns a promise, that device is not sent.
- If `onRtpReceiver` throws or returns a promise, only that track fails. Finch tries three times and then reports the error. If a key is missing, attach the transform anyway and drop frames until the key arrives.
- Video that decodes nothing for a few seconds makes Finch subscribe again, so the hook can run again for the same participant.
- Encrypted video works with VP8 and VP9. In Chrome, AV1 and H264 gave no video when whole frames were encrypted.
- Captions, transcription and recording cannot read encrypted media, so turn them off for those calls.
- Encrypt chat and room data yourself before sending them. Names, presence and audio levels stay visible to Flock.

### Diagnostics and advanced use

| Method | Returns |
| --- | --- |
| `diagnostics.createReport()` | Redacted JSON of at most 32 KiB, for a problem report the user chooses to send |
| `diagnostics.inboundStats()` | Packets, bytes, decoded frames, audio energy and whether it is paused, per remote track. Growing counters prove that media flows |
| `diagnostics.health()` | The state of each media path. `subscribe()` listeners run when it changes |
| `advanced.preload()` | Loads the media code before the user joins |
| `advanced.publications()`, `advanced.setLayerDemand()` | Choose the video layers yourself, most important first: entries beyond the server's camera limit are left out. `null` returns to automatic |
| `advanced.renew()`, `advanced.restartIce()` | Normally automatic |

## React

These bindings use the new `Call` from `@frappe/finch` and re-export everything in it.

```tsx
import { CallProvider, useCall, useCallStatus } from "@frappe/finch-react";
import { Meeting } from "@frappe/finch-react/ui";
import "@frappe/finch-react/style.css";

function Room({ room }: { room: string }) {
  const call = useCall();
  const status = useCallStatus();
  if (status !== "idle" && status !== "ended") return <Meeting />;
  return <button onClick={() => void call.join({ getGrant: (request) => fetchGrant(room, request), mic: true })}>Join</button>;
}

export const root = (
  <CallProvider>
    <Room room="standup" />
  </CallProvider>
);
```

- `CallProvider` creates one `Call` and leaves it on unmount. Pass `call` to use your own, `options` to configure the one it creates, or `leaveOnUnmount={false}` to keep the call going. These props are read once.
- A hook has the state and the actions of one feature: `useMic()`, `useCamera()`, `useScreen()`, `useSpeaker()`, `useDevices()`, `useChat()`, `useHands()`, `useReactions()`, `usePolls()`, `useLobby()`, `useCaptions()` and `useRecording()`. A component re-renders only when that feature changes.
- `useCallStatus()`, `useConnection()`, `useParticipants()`, `useParticipant(id)` and `useLocalParticipant()` return state. `useCallSelector(selector, equals?)` reads anything else from the snapshot.
- `<Video participant={participant} source="screen" />` shows a camera or a shared screen, and your own camera without a participant. `useVideo(id, source)` returns a ref for your own `<video>`. Keep the element mounted while the camera is enabled, also without a track, because its size and visibility decide which quality to receive.

Full example: [`examples/react-meeting`](../../examples/react-meeting/).

## Vue

```ts
import { createApp } from "vue";
import { Call, createCallPlugin } from "@frappe/finch-vue";
import "@frappe/finch-vue/style.css";
import App from "./App.vue";

createApp(App).use(createCallPlugin(new Call())).mount("#app");
```

- `createCallPlugin(call)` provides the call to the whole app. `provideCall(call)` provides it to one component and everything below it. Both create a `Call` when you pass none, and leave it on unmount unless you pass `{ leaveOnUnmount: false }`.
- The hooks have the same names as in React. Hooks with one value return a `ComputedRef`. Hooks with several return one reactive object: use `mic.muted`, and do not destructure it.
- `useVideo(elementRef, participantId, source)` connects your own `<video>`.

Full example: [`examples/vue-meeting`](../../examples/vue-meeting/).

## Ready-made UI

`@frappe/finch-react/ui` and `@frappe/finch-vue/ui` export the same components. `<Meeting>` is a whole call screen. Give it children to replace its layout with any of the parts or your own components:

```tsx
<Meeting strings={{ leave: "Hang up" }}>
  <CallNotice />
  <ParticipantGrid />
  <Toolbar>
    <MicButton />
    <LeaveButton />
  </Toolbar>
</Meeting>
```

- Parts: `CallNotice`, `ParticipantGrid`, `ParticipantTile`, `Toolbar`, `MicButton`, `CameraButton`, `ScreenButton`, `CaptionsButton`, `LeaveButton`, `CaptionsOverlay`, `ReactionBar`, `PeoplePanel`, `ChatPanel`, `PollsPanel` and `DeviceSettings`.
- `CallNotice` shows errors, why a call ended, and a button when the browser blocks sound. Include it in a custom layout, or users see none of these.
- `ParticipantGrid` shows the local user first and adds a tile for each shared screen. Its child is a function of the participant in React and a scoped slot in Vue. It then renders only what you return, so render shared screens yourself.
- Buttons the user may not use are hidden. The mic button mutes instead of closing the mic.
- `ChatPanel` marks messages as read while it is mounted.
- `strings` on `<Meeting>` replaces any text (`defaultStrings` lists them).
- To restyle, override the `--finch-*` variables on `[data-finch-meeting]` or target the `data-finch-*` attributes. Every part takes a class.

## Video quality

A tile that is small gets a small video, and a tile outside the viewport or in a hidden tab stops receiving video until it is visible again. Audio and picture-in-picture continue. Set `maxCameras` and `pauseVideoWhenHidden` on `Call` to change this, `call.video.pin(id)` to keep a camera, or `call.advanced.setLayerDemand()` to decide yourself.

## Bundlers

The packages are standard ES modules and work with any bundler. `@frappe/finch` loads `mediasoup-client`, which has CommonJS dependencies, with a dynamic import when you first join. The Vite **dev server** does not pre-bundle it automatically, and `join` then fails with `Device is not a constructor`. Add it to `optimizeDeps`:

```js
// vite.config.js
export default {
  optimizeDeps: { include: ["mediasoup-client"] },
};
```

`vite build` does not need this.
