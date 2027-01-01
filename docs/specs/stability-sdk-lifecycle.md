# SDK lifecycle and authority

`Call` owns media lifecycle work for the React and Vue bindings. Each activation
fences asynchronous capture, subscriptions, transport callbacks and join completion.
Tracks are announced only after receiver readiness succeeds. Failed setup closes
both Consumer sides before at most three attempts (250/500ms backoff). A lost
create reply is cleaned up by producer identity before another create. Cleanup
failure closes the attachment rather than accumulating ambiguous Consumers.

`inboundStats()` adds producer/Consumer identity, packets, decoded frames and audio
energy (where the browser supplies it). Counters must advance across samples of
the same producer; a connected transport or live track is insufficient evidence.
`mediaInventory()` returns this authenticated connection's gateway resources.

Configure automatic recovery once at the application authorization seam:

```ts
const call = new Call({
  recovery: {
    freshGrant: (reason, signal) => backend.issueFreshParticipantGrant(reason, signal),
    recapture: true,
  },
});
call.onRecoveryChange = state => showRecoveryState(state);
```

The callback returns a complete `JoinGrant` and runs on the application's
backend authorization path. For a bound Media Session, the grant carries the
same session and incarnation. It must issue a new single-use grant for every call;
backend credentials never belong in the browser. `recapture: true` is explicit
consent to reacquire desired mic/camera capture after signaling loss. Screen
capture is never automatically reacquired. Without recapture consent, reconnect
restores subscriptions only. `leave()` cancels recovery and pending media work.
Terminal authorization closures do not compete with a replacement attachment.

When a connection is lost during `join()`, `join()` waits for the resume or recovery
and settles with its outcome. `leave()` ends the wait with `obsolete_activation`.

Fresh-grant recovery enters `recovering` and makes one attempt at a time.
The first delay is randomized between 125 and 250 ms. After each failure the
upper bound doubles, up to five seconds. Each delay is drawn from the upper
half of that interval. A browser `online` event can bring a pending retry forward.

The deadline starts when the SDK needs a fresh grant. It covers waiting,
grant acquisition, admission and recapture. The default is 90 seconds, so that
a call can outlast the lease of a gateway that stopped and move to another one.
Set `recovery.reconnectBudgetMs` to override it. Forward the optional
abort signal to your grant request so Leave and the deadline can cancel the
fetch. Map a denied or expired login to `AuthorizationError` to stop immediately
with `authority_required`. A deadline produces `exhausted`. Success produces
`media_pending` while the browser establishes media delivery, then `undefined`
once the transports in use are connected. With `recapture`, a source that cannot
restart is reported through `onError` and stays off; the call continues.

The same callback supplies proactive renewal. `renew()` is also public and
single-flight. Renewal starts 30 seconds before expiry, or halfway through the
remaining lifetime for short grants. Each grant request is aborted after 15
seconds, or when the call ends. One transient retry obtains another grant.
Successful renewal retains the Participant Connection and its transports,
refreshes the ICE servers and restarts ICE on those transports. Denied sources
are stopped and newly authorized directions can open.

When the configured relay is unavailable, protocol 1 join and renew replies
include `iceServers: []` and `relayUnavailable: true`. The SDK can join over
direct paths. An application that sets `iceTransportPolicy: "relay"` receives
`turn_unavailable` immediately. Renewal extends grant authority while keeping
the previous ICE servers without restarting ICE. Existing relay credentials
retain their own expiry. The next healthy renewal refreshes ICE normally.
Older SDKs apply the empty list and restart ICE. On a relayed session they may
end the call with `ice_refresh_failed` if no fresh relay path is selected within
five seconds.
No renewal revives expired native authority. Failed renewal surfaces
`authority_required`; a fresh attachment is necessary after terminal expiry.

The local demo opts into this behavior with `?recovery=1`. Its backend still owns
all grant issuance. Local qualification leaves production fencing open.

## Media health and bounded repair

`mediaHealth()` reports exact Producer/Consumer IDs, typed `MediaHealthState`,
attempt counts and `expectedActivity` (`active` or `unknown`). This is separate
from signaling state. Core owns the sampler and repair ladder; framework bindings
continue to expose core errors. `onError` receives `FinchError` with code
`media_recovery_exhausted` when a path gives up. Applications should show that
terminal error; the engine does not restart an exhausted ladder indefinitely. Joined state alone is not health.

Video source activity uses changes in a private 16×16 captured-track pixel sample,
not outbound RTP, encoding counts or frame timestamps. No pixels are exported or
retained in reports. Static or unavailable capture, rejected probe playback,
missing/reset counters and hidden documents cannot establish a stall. Sampling
is conservative: small or periodic motion may remain unknown. It does not prove
camera/display provenance or physically visible content. Audio retains its source
energy meter. Receivers require positive exact-Producer ingress evidence. A
paused Consumer or natively muted receiver can establish absent delivery before
its first RTP report. This still requires advancing ingress for that Producer.

After six eligible flat samples, send repair tries track reattachment, send ICE
restart, republication of the owned track, then send transport replacement. Video
receive repair requests a keyframe, recreates the Consumer once, then tries
receive transport replacement. Audio tries three Consumer recreations before
transport replacement. A path with no positive packet count gets a three-second
startup grace (which never resets once positive media arrives). After a stall is confirmed, subsequent steps generally need two
flat samples, or one for send transport replacement after republication.
Transport replacement spends a per-slot token bucket (`3` replacements per
`10 min`) with a `30 s` exponential cooldown refunded on failed allocation and
cleared after `30 s` of continuous healthy eligible delivery
([ADR 0040](../adr/0040-sdk-resilience-and-repair-budgets.md)). It uses current authority and owned
tracks and recreates other paths sharing that slot. Other transport slots stay
in place.

`MediaHealth` schedules checks at a fixed `500 ms` rate (waiting `500 ms` minus
sample duration, with both native `getStats()` and signaling evidence inside that
interval). Before any async `evidence()` read, it snapshots live `consumers` so
concurrently announced Consumers are not deleted if the snapshot races; exact SFU
ingress counts take priority over redundant native sender stats, transport-wide
native reports are fenced to the Consumer's SSRCs or `trackIdentifier`, and
switching counter origin resets flat/progress baselines without clearing attempt
counts. Republishing with a retained track keeps capture activity meters so
post-republish confirmation retains its baseline. Asymmetric slot teardown
detaches send media before clearing the send transport reference, while clearing
receive transport routing before closing receive media so in-flight callbacks
cannot queue new subscriptions onto a closing transport. Concurrent `consume()`
calls run without serializing across the public `join()` barrier so
`mediasoup-client` coalesces receive SDP renegotiations into one batch.

Continued flat samples after the last attempt cause typed exhaustion. Three
successive progress samples clear degradation without resetting the attempt
budget. Counter decreases require fresh positive progress before becoming
eligible again. Missing evidence stays unknown. Visibility changes clear sample
baselines while preserving attempt budgets.

Authority Renewal keeps the Participant Connection, allowed Publication
Activations and Consumers, transport callbacks, and repair budgets. It applies
the new permissions before refreshing ICE on the existing authorized transports,
normalizes wire closure reasons (`remove_participant -> removed`,
`ban_subject -> banned`, expiry/lease reasons -> `authority_expired`), and leaves
non-resumable foreground relay-nomination failures to socket-close recovery.
If a sender track reattachment is in flight, renewal sets `repair.renewed = true`,
defers send ICE refresh until attachment completes, and re-applies `senderDemand`
active encodings after `track_attach`. Renewal waits for receive refresh and, on an observed relay path, for fresh
local relay-port selection (falling back to stats ID or `ufrag` if ports are absent). A deferred refresh failure closes the connection if it is
still current. Renewal cancels pending input replacements on existing
Publications while letting an authorized first publication finish under its
original capture intent, and an in-flight `publish()` survives mid-publication
send-transport replacement by retaining its captured track, active
`MediaProcessor`, and transfer ownership across `sourceTails` until `produce` commits. Obsolete work checks current ownership before
stopping capture. Screen sharing sets `track.contentHint = "detail"` alongside
best-effort `degradationPreference = "maintain-resolution"`, ignoring browser
rejections where unsupported.

`MediaHealth` background polling uses the lightweight `mediaEvidence` projection
(`detail: 'health'`) that skips `ss` worker UDP checks and outbound Consumer
stats, reserving full OS/Worker observations and raw diagnostics for explicit
local calls to `createProblemReport()` and `exportDiagnostics()`.
`createProblemReport()` never uploads automatically, emits only allowlisted
enumerated states and numeric stats, and excludes raw diagnostics, participant
identities, and device IDs. Inventory polling reconciles both lost publication
and lost closure events.
`exportDiagnostics([{producerId, playRejected, paused, readyState}])` accepts only
application-supplied playback metadata: playback rejection and actual media loss
are different observations. RTP and decode may continue while an element cannot
play. Polling provides eventual reconciliation with no real-time scheduling guarantee.

## MeetingSession integration

`new MeetingSession({recovery:{freshGrant,recapture:true}})` configures the same
Call recovery engine. An existing exclusive Call remains supported. Snapshots
expose recovery state, per-path media health and reconciled current local tracks;
React/Vue UI display these independently of blocked element playback. Freeze the
backend request identity for each activation; the examples capture room/subject
at Join. Core rejects reconnect or renewal grants with a different project, room, or
bound Media Session identity.
The signaling endpoint remains fixed for recovery. Leave cancels pending work.

While idle or closed, `preview` and `selectDevice` acquire mic or camera
capture. Preview uses an explicit device or one remembered through the optional
device storage hook, falling back to the browser default when that device is
unavailable. Publishing the source transfers existing preview capture to the
Publication on commit. `releasePreview` releases pending and owned preview
capture. The application can supply a track processor through `setProcessor`.

During a call, `selectDevice` uses core `replaceInput`. It acquires and validates
the replacement, updates the existing Producer track, and then stops the old
input. Acquisition failure or successful rollback preserves a working Publication.
If native rollback fails, core retires the broken Publication, reports the error,
and retains the old live track for explicit republish. Disabling the source or
leaving releases retained capture. Failed server retirement closes the Participant
Connection.

After Join, `MeetingSession` watches `devicechange`. It requests the browser's
default input when a current mic or camera device ID disappears and the default
output if the selected speaker disappears. Core also attempts default input
replacement when a current mic or camera Producer emits `trackended`. A screen
track ending unpublishes the screen source. Device fallback errors surface through
the session.

Playback attachments return only detach. Core retries blocked play synchronously
on trusted document pointer/keyboard input and paused/blocked elements on visible
resume, pageshow and visibility change. One document listener set serves both
bindings; one pending play per attachment collapses bursts. Detach, replacement
and track end release listeners and fence delayed completions. There is no timer
or capture/signaling work in playback recovery, no audio muting workaround and no
promise to bypass browser policy. `onBlocked` remains a passive core observation
of NotAllowedError; a resolved play clears it. React `useTrack(track)` returns a
ref; Vue `useTrack(element,track)` owns teardown with no return facade.
`usePlaybackTrack`, attachment `.retry()` and Enable playback buttons are removed
intentionally before release. Default Meeting UI shows connection state, a plain
Reconnecting notice during recovery, and errors; raw health rows remain diagnostic
snapshot data rather than default product fields. The examples already use the
single `recovery: {freshGrant, recapture:true}` config, pinned to Join identity;
applications provide authorization, not media repair orchestration.
