# The Call API

Status: proposed in [ADR 0080](../adr/0080-one-call-object-for-apps.md). `Call` is built and exported from `@frappe/finch`. React and Vue use it. The old classes stay in `@frappe/finch/legacy` until the remaining browser tests have moved. Its types are in [`packages/core/src/call/types.ts`](../../packages/core/src/call/types.ts). The rest is not built.

## Joining

`join({ getGrant, mic?, camera?, resumeDevices? })`

- The SDK calls `getGrant({ reason, clientId, signal })` for `join`, `renew` and `reconnect`. Each call must return a new grant.
- The app passes the grant through unchanged. The SDK rejects a renewed grant for another project, room, session or incarnation, so `getGrant` must remember the room the user joined and not read it again from an input field.
- `clientId` identifies this `Call` and stays the same across reconnects, so one user can join from two tabs. The backend passes it to `createGrant()`. A backend that assigns its own ignores it, and must then return the same one for each grant of a call.
- Throwing `CallError('access_denied')` from `getGrant` stops at once. The SDK retries any other failure while renewing or reconnecting, until `reconnectTimeoutMs`.
- The SDK connects to the signaling URL in each grant. Apps never pass one. An operator who proxies signaling sets `FLOCK_SIGNALING_URL` to the proxy's address.
- The promise resolves when the status is `joined`, including after a wait in the lobby. It rejects if the user is denied, the join fails or `leave()` is called.
- A denied permission or missing device does not fail the join. It appears in `snapshot.mic.error` or `snapshot.camera.error`.

## Status

| Status | Meaning |
| --- | --- |
| `idle` | Not in a call. A failed `join()` returns here with `snapshot.error` |
| `joining` | Getting a grant and connecting |
| `waiting` | In the lobby |
| `joined` | In the call |
| `reconnecting` | The connection dropped and the SDK is restoring it. Participants stay listed, without remote tracks |
| `ended` | Over. `endReason` says why. `join()` starts a new call |

`leave()` stops local devices before it contacts the server.

## Devices

| Action | Effect |
| --- | --- |
| `mic.enable()`, `camera.enable()` | Turns the device on. In a call it is sent, before a call it is only local |
| `mic.disable()`, `camera.disable()` | Turns the device off and releases it |
| `mic.mute()` | Stops sending and keeps the device open, so unmuting is instant |
| `mic.unmute()` | Sends again. Turns the mic on first if it is off |
| `mic.toggleMute()`, `camera.toggle()` | What a mic or camera button should do |
| `setDevice(id)` | Switches now if the device is on. Otherwise only remembers the choice |

- `mic.muted` is true whenever nobody can hear the mic, so it is also true when the mic is off. `mic.enabled` says whether the device is open.
- `enable()` before `join()` is the preview. `join({ camera: false })` turns it off again, and leaving the option out keeps it as it is.
- Camera soft-mute ([ADR 0049](../adr/0049-media-codecs-transport-and-soft-mute.md)) is not exposed: a stopped camera should turn its light off.

## Participants, video and audio

- `participants` includes the local user. Names fall back to `userId`.
- A camera can be `enabled` with no `track`, for example when the tile is off screen. Show an avatar then.
- `video.attach()` decides quality from the size and visibility of attached elements. Until the first `attach()`, the SDK receives the cameras the server selects, and `maxCameras` has no effect. Pinning before then requests the pinned cameras and the others up to the server's limit. `ME` in place of a participant ID, or `<Video />` without a participant, shows the local camera, also before the call.
- The SDK plays remote audio. When the browser blocks it, `speaker.blocked` is true and `speaker.resume()` in a click handler starts it.
- `participantJoined` and `participantLeft` skip the people present when joining and any changes caused by a reconnect.

## Actions and errors

- Every action returns a promise. It is safe to ignore: a failure also goes to `snapshot.error` and the `error` event, and causes no unhandled rejection. Awaiting it still throws. An action cut short because the call ended throws `cancelled` and is not recorded as an error.
- Everything the SDK throws is a `CallError` with a `code` from a fixed list, the original server code in `detail`, and `retryable`.
- A listener that throws does not affect the call or other listeners.
- `snapshot.can` says what the grant and role allow, so an app can hide a button instead of handling `action_denied`.
- `unreadCount` counts messages from others that arrived after joining and since `markRead()`.
- A room data write succeeds once the server accepts it, also for a user who may not read the channel.

## React and Vue

- A hook has the state and the actions of one feature: `const mic = useMic()`, then `mic.muted` and `mic.toggleMute`.
- In React, actions keep their identity between renders. `onClick={mic.toggleMute}` works, but the `no-misused-promises` lint rule asks for `onClick={() => void mic.toggleMute()}`.
- In Vue, hooks with one value return a ref. Hooks with several return one reactive object, which loses reactivity when destructured, like a Pinia store.
- `useCallSelector()` reads anything else from the snapshot. React does not require a stable selector.
- `<Meeting>` has a default layout. Its children replace that layout and can be the ready-made parts or the app's own. `ParticipantGrid` takes a render function in React and a scoped slot in Vue. By default it shows the local user first and a full-width tile for each shared screen.
- The ready-made mic button mutes. All text comes from `strings`.

## Server SDKs

- `createGrant()` without `session` uses the room's current session or starts one. Apps that manage sessions pass `session`.
- Errors carry the `operationId`. Retrying with it never applies a change twice.
- `retryable` follows the error code, so `session_ending` is retryable and `project_budget_exceeded` is not.
- `recordings.download()` streams in both languages, and its timeout covers only the wait for the first byte.

## Server changes needed

1. Every grant names its signaling URL. Today only a Flock with several Media Nodes does. A single host returns `FLOCK_SIGNALING_URL`, which defaults to `wss://FLOCK_DOMAIN/signal`, and the development stack returns its local address.
2. `/v1/grants` takes an option to use or create the current session. Until then `createGrant()` makes two requests, because Control answers `session_required` after a room's first session.
3. Room, user and client IDs allow only letters, digits, `_` and `-`, up to 80 characters, so an email address fails as `userId`. Either Control accepts more, or `createGrant()` explains the rule in its error.

## Names

| Before | After |
| --- | --- |
| `MeetingSession`, `Call` | `Call` |
| `MeetingProvider`, `createMeetingPlugin`, `provideMeeting` | `CallProvider`, `createCallPlugin`, `provideCall` |
| `useMeeting`, `useMeetingSession`, `useMeetingSelector` | `useCall`, `useCallSelector` and the feature hooks |
| `useTrack`, `attachTrack` | `<Video>`, `useVideo`, `video.attach` |
| `useAdaptiveDelivery`, `createAdaptiveDelivery` | Automatic. `maxCameras` and `pauseVideoWhenHidden` on `Call` |
| `connection`, `subject`, `endpoint` | `id` or `participantId`, `userId`, `clientId` |
| `recovery.freshGrant`, `renew()` | `join({ getGrant })`, `advanced.renew()` |
| `recovery.recapture` | `join({ resumeDevices })`, on by default |
| The `url` argument of `connect` and `join` | None. The grant has it |
| `state`, `recovery`, `admission.status` | `status`, `endReason` |
| `setSource`, `publish`, `unpublish`, `preview` | `mic`, `camera` and `screen` actions |
| `setMuted`, `selectDevice`, `setProcessor` | `mic.mute`, `mic.setDevice`, `mic.setProcessor` |
| `selectSpeaker` | `speaker.setDevice` |
| `daily`, `unreadChat`, `setChatOpen` | `chat`, `hands`, `reactions`, `polls`, `chat.markRead` |
| `sendChat`, `pinChat(null)` | `chat.send`, `chat.unpin` |
| `setHand(false, connection)` | `hands.lower(participantId)` |
| `decideLobby`, `lobbySnapshot`, `onLobbyChanged` | `lobby.admit`, `lobby.deny`, `snapshot.lobby` |
| `moderateParticipant(id, 'ban_subject')`, `setRole` | `moderation.ban(userId)`, `moderation.setRole` |
| `toggleCaptions(true)` | `captions.enable()` |
| `toggleCapture`, `toggleTranscription`, `transcription` | `recording.start`, `recording.stop`, `snapshot.recording` |
| `roomData` | `data` |
| `sharedStage` | `stage` |
| `setReceiverDemand`, `setPins` | `advanced.setLayerDemand`, `video.pin` |
| `onRtpReceiver` with `producerId` | `onRtpReceiver` with `participantId` and `source` |
| `createProblemReport`, `exportDiagnostics` | `diagnostics.createReport` |
| `iceTransportPolicy`, `turnTransport` | `relay` |
| `AuthorizationError`, `FinchError` | `CallError` |
| `@frappe/finch-server`, `FlockServerClient` | `@frappe/flock-server`, `FlockClient` |
| `verifyWebhookSignature` | `verifyWebhook` |

## What the Suite rewrite shows

`usePlatformConnection.ts` and `usePlatformStage.ts` have 894 lines today. Draft replacements have 92. This is not a like-for-like count: the drafts leave out guest credentials, error texts, telemetry and Suite's own stage layout. These parts disappear because of the API:

- Comparing each new grant with the first one.
- Detecting the end of a call by watching snapshots in a microtask, and comparing participant lists for join and leave notices.
- Keeping the old participants on screen while reconnecting.
- Matching publications to tracks, measuring tiles, choosing layers and counting revisions.
- Maps of audio elements, retrying blocked audio, and a second audio pipeline to find the speaker.
- A separate camera and mic preview with its own race handling.

Suite's lobby, host controls and chat have their own backend and stay as they are.

## Order of work

1. Fix the bugs found in the SDK review on the current API, with regression tests.
2. Build the new `Call` over the existing engine, and keep the old classes internal until their callers are gone.
3. Move React, Vue, the examples, the recorder and the SDK tests to it. Then the docs.
4. Rename the server SDK, add `createGrant()` sessions, typed events and Python streaming.
5. Publish one alpha and move Suite to it.
