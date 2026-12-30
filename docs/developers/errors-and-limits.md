# Errors and limits

Every Flock error carries a stable machine `code`. Branch on the code, never on the message text or HTTP status.

- Backend API: JSON body `{"code", "message"}`. See [Grant flow](grant-flow.md#error-responses) for HTTP statuses.
- SDK: rejected promises and `onError` receive `AuthorizationError` or `FinchError`, both with `.code`.

## Backend API codes

Returned by `/v1/sessions/*`, `/v1/grants`, `/v1/moderation` and the read routes.

| Code | Cause | What to do |
| --- | --- | --- |
| `invalid_credentials` | Missing, unknown or inactive backend credential, or inactive Project | Check the `Authorization: Bearer` secret. Do not retry automatically |
| `invalid_request` | A field failed validation: name not matching `[a-zA-Z0-9_-]{1,80}`, `ttl` outside 1–300, missing or over-long `operation_id`, bad `display_name` or `caption_title`, wrong JSON types, or a body that is not JSON (HTTP 400) | Fix the request. See [Limits](#limits) |
| `invalid_actions` | `actions` contains an unknown action | Use only the actions listed in [Grant flow](grant-flow.md#post-v1grants) |
| `invalid_role` | `role` is not `host`, `cohost`, `member` or `guest` | Fix the role |
| `action_denied` | The requested role or permissions are not allowed: `manage_data` without `host`/`cohost`, `moderate_hands` for a `guest`, `meeting_type` without `host`, or a second `host` in the Room | Lower the permissions, or pick another role |
| `scope_mismatch` | The request names another Project, or a `session`/`incarnation` that is not the Room's current session | Call `sessions/ensure` again and use the session it returns |
| `session_required` | The Room is past its first session and the grant or moderation request has no `session` | Always pass `session` and `incarnation` from `sessions/ensure` |
| `session_ending` | The previous session is still shutting down | Retry `sessions/ensure` after a short delay with backoff |
| `media_capacity` | No Media Node can take the session | Retry the grant after a short delay with backoff |
| `session_ended` | The session is no longer active | Call `sessions/ensure` to start or select the current session |
| `room_ended` | The Room was ended with `end_room` | Rooms do not reopen. Use a new room name |
| `subject_banned` | The Subject is banned from this Room | Do not retry. Tell the user |
| `endpoint_closed` | This endpoint was closed by `close_endpoint` for this session | Do not retry with the same endpoint in this session |
| `operation_conflict` | The `operation_id` was already used with a different request body | Generate a new `operation_id` for a new intent |
| `e2ee_unsupported` | `e2ee_required: true` (HTTP 422) | End-to-end encryption is not available yet |
| `not_found` | Unknown route, Room or operation, or a Room that belongs to another Project (HTTP 404) | Check the path and room name. Flock does not reveal other Projects' rooms |
| `session_state_unavailable` | The Room's session state is inconsistent | Retry later. Report it if it persists |

## SDK and signaling codes

`AuthorizationError` means the participant's authority was refused or ended. The same grant can never succeed. Get a new grant from your backend, or end the call and tell the user. `FinchError` covers everything else.

### At join

| Code | Class | Cause | What to do |
| --- | --- | --- | --- |
| `invalid_grant` | Authorization | Unknown or malformed grant token | Request a new grant. Pass the grant JSON unchanged |
| `grant_expired` | Authorization | The grant's `ttl` passed before `join` | Request the grant just before joining |
| `grant_replayed` | Authorization | The grant was already used | Request a new grant for every join and rejoin |
| `retry_required` | Finch | The allocated shard router closed asynchronously before join committed | Retry with a fresh grant |
| `scope_mismatch` | Authorization | The grant was issued for another room, project or session | Issue the grant for the room you join. For recovery, use the same session |
| `session_ended`, `room_ended`, `subject_banned` | Authorization | As in the backend table | As in the backend table |
| `lobby_denied` | Finch | A host denied the lobby request | Tell the user. Do not loop |
| `room_full` | Finch | The room reached its participant limit (default 1,000), or every Worker is at its participant limit | Tell the user, or try later |
| `join_budget_exceeded` | Finch | Admission stayed busy (`room_busy`) for the whole 3-second join budget | Retry after a randomized delay |
| `turn_unavailable` | Finch | `iceTransportPolicy: "relay"` but no TURN relay is available | Allow direct paths, or fix TURN |
| `invalid_state` | Finch | Wrong order: `join` before `connect`, `connect` while joined, publishing before join | Call `leave()` first, or fix the call order |
| `connection_timeout`, `connection_failed` | Finch | The signaling WebSocket did not open within 10 seconds, or failed | Check the `/signal` proxy, `Origin` check and `ws://` vs `wss://` |

### During a call

These arrive on `onError` (or reject the pending method). Closures are `AuthorizationError` and leave the call `closed`.

| Code | Class | Cause | What to do |
| --- | --- | --- | --- |
| `removed` | Authorization | A host or your backend removed the participant | Show it. A rejoin needs a new grant |
| `banned` | Authorization | The Subject was banned | Show it. Do not rejoin |
| `session_ended`, `room_ended` | Authorization | The session or Room was ended | Show it |
| `authority_expired` | Authorization | The grant lifetime ran out without renewal | Configure `recovery.freshGrant` to renew in place |
| `attachment_replaced` | Authorization | The same Subject + endpoint joined elsewhere | Give each tab or device its own `endpoint` |
| `replacement_unavailable` | Authorization | The gateway could not take over the connection | Join again with a new grant |
| `action_denied` | Authorization | The grant lacks the action (for example `publishScreen` without `publish_screen`), or a host-only method was called | Hide the control, or issue a grant with the action |
| `not_joined` | Authorization | A media request was made before join completed | Wait for state `joined` |
| `connection_closed`, `not_connected` | Finch | Signaling dropped, or a method was called without a connection | Without `recovery`, join again with a new grant |
| `request_timeout` | Finch | A signaling request got no reply within 10 seconds | Retry the action once. Check network health |
| `reconnect_timeout` | Finch | Automatic recovery missed its deadline (`reconnectBudgetMs`) | Offer a manual rejoin |
| `ice_refresh_failed` | Finch | No relay path was reselected after an ICE refresh | Offer a manual rejoin |
| `media_recovery_exhausted` | Finch | Repeated media repair failed for a Producer or Consumer | Show the error. For received media, the SDK tries again every 15 seconds. It stops retrying media you send |
| `rate_limited` | Finch | Chat, reactions, hands, polls or room data sent too fast | Back off. See [Rate limits](#rate-limits) |
| `message_too_large`, `invalid_message`, `invalid_poll`, `invalid_option`, `poll_closed`, `poll_limit`, `invalid_reaction`, `invalid_hand` | Finch | Invalid chat, poll, reaction or hand input | Fix the input. See [Limits](#limits) |
| `invalid_data`, `data_limit`, `data_conflict`, `capacity_exceeded` | Finch | Invalid room data write or policy, a room data size limit, or a duplicate write | Fix the input, or reduce the stored data |
| `invalid_demand`, `policy_paused` | Finch | Invalid receiver demand, or the requested source is outside it | Keep `visible` within `visibleCameraLimit` |
| `consumer_closed` | Finch | The server closed a newly created Consumer (such as warm-slot eviction) before `resume` completed | Handled automatically by SDK retry |
| `slow_consumer` (`4008`) | Finch | Client WebSocket backpressure exceeded `256 KiB` buffered bytes or `65` queued messages | Reconnect with a fresh grant and new roster snapshot |
| `obsolete_activation`, `obsolete_capture`, `activation_cancelled` | Finch | A newer `join`, capture or `leave` superseded this one | Usually ignore |
| `unsupported_output` | Finch | `selectSpeaker` is not supported by this browser | Hide the speaker picker |

`onRecoveryChange` reports the recovery outcome separately: `exhausted` means the deadline passed. `authority_required` means `freshGrant` threw an `AuthorizationError` or renewal was refused. In both cases ask the user to rejoin.

## Limits

Defaults for the local stack. Operators can change the configurable ones.

### Identity and grants

| Item | Limit |
| --- | --- |
| Room, Subject, endpoint, room data channel and client IDs | `[a-zA-Z0-9_-]`, 1–80 characters |
| `display_name` | 1–120 characters after trimming |
| `caption_title` | ≤ 160 characters, normalized text without control characters |
| `operation_id` | 1–80 characters |
| Grant `ttl` | 1–300 seconds, default 300 |
| Grant use | Once |
| Backend request body | 8,192 bytes |
| Hosts per Room | One `host` Subject; any number of `cohost` |

### Connection and rooms

| Item | Limit | Configurable with |
| --- | --- | --- |
| Signaling connect timeout | 10 s | none |
| Time from connect to `join` | 10 s, then the socket is closed | none |
| SDK request timeout | 10 s | none |
| Join admission budget | 3 s (after lobby admission), retrying `room_busy`; 750 ms per-room lane queue limit | none |
| Signaling message size | 64 KiB; disconnect (`4008`) above 256 KiB buffered or 65 pending handlers | none |
| Participants per Room | 1,000 | `FLOCK_ROOM_PARTICIPANT_LIMIT` (2–1,000) |
| Participants per Worker | 200 | `FLOCK_ROOM_WORKER_PARTICIPANT_LIMIT` |
| Concurrent admissions per Room | 8 | `FLOCK_ADMISSION_CONCURRENCY` (1–32) |
| Gateway join starts per second | Disabled | `FLOCK_ADMISSION_PER_SECOND` (0–1000, halved under high event-loop lag) |
| Forwarded cameras per receiver | 16 visible (`visibleCameraLimit`), plus personal pins (up to 49) and scoped recorder demand | `FLOCK_MAX_VISIBLE_CAMERAS` |
| Automatic renewal | 30 s before expiry (halfway for grants shorter than that) | grant `ttl` |
| Recovery deadline | 90 s | `recovery.reconnectBudgetMs` |

A full 1,000-person room needs at least five Workers at the default per-Worker limit. See [group-call configuration](../specs/group-calls-configuration.md).

### Chat, polls and reactions

| Item | Limit |
| --- | --- |
| Chat message | 4,096 UTF-8 bytes, not empty. The last 100 messages are kept |
| Poll | Question ≤ 1,024 bytes, 2–10 distinct options of ≤ 256 bytes each |
| Polls per session | 20; the oldest closed poll is dropped when needed (`poll_limit` if none is closed) |
| Reactions | 👍 👏 ❤️ 😂 🎉, shown for 3 seconds |

### Room data

| Item | Limit |
| --- | --- |
| Channels per Room | 32 |
| All channel policies together | 16 KiB |
| Entries per channel (`history`) | 1–200, default 200 |
| `maxLength` | 1–8,192, default 2,000 |
| Stored state per Room | about 96 KiB |
| Rooms with room data per gateway | 64 active sessions |

### Capture

| Item | Limit | Configurable with |
| --- | --- | --- |
| Capture length | 4 hours | none |
| Recordings at once | 1 per worker realm (`FLOCK_RECORDING_REALM`) | `FLOCK_RECORDING_CAPACITY` |
| Recording size | about 1.3 GiB, a full Capture at the encoder's peak rate (`650k` video + `64k` audio + 10%) | `FLOCK_RECORDING_CAPTURE_BYTES` |
| Recording storage | 4 GiB; each active recording reserves twice its size | `FLOCK_RECORDING_STORAGE_BYTES` |
| Capture free-space floor | 9 GiB minimum remaining filesystem space | `FLOCK_RECORDING_MIN_FREE_BYTES`, `FLOCK_TRANSCRIPTION_MIN_FREE_BYTES` |
| Recording video | 1280×720 at 30 fps, H.264 at 550 kbit/s (`-maxrate 650k`) plus 64 kbit/s AAC | none |
| Transcription audio per Capture | about 302 MiB: 4 hours with five unmuted participants | `FLOCK_TRANSCRIPTION_CAPTURE_BYTES` |
| Transcription audio per project | twice the per-Capture limit | `FLOCK_TRANSCRIPTION_PROJECT_BYTES` |
| Transcription audio stored | six times the per-Capture limit | `FLOCK_TRANSCRIPTION_STORAGE_BYTES` |
| Transcriptions at once per project | 2 | `FLOCK_TRANSCRIPTION_PROJECT_ACTIVE` |

A recording that reaches its size limit stops and is delivered as partial. With more recordings at once, raise the storage limit to match.

Transcription audio is held while a participant is heard; silent and muted participants add nothing where the browser stops sending during silence, as Chrome does. The gateway stores the Opus the browser sent, normally about 4 kB/s, when control has ffmpeg (`FFMPEG_PATH`), and as raw 24 kHz audio, 48 kB/s, otherwise. When a Capture reaches its limit, a transcript-only Capture stops; with video, recording continues and the transcript marks the rest as missing.

### Rate limits

Per Subject and endpoint (room data: per Subject), in a sliding window. Exceeding a limit returns `rate_limited`.

| Action | Limit |
| --- | --- |
| `sendChat` | 5 per 10 s |
| `react` | 3 per 5 s |
| `setHand` | 10 per 10 s |
| `createPoll` | 3 per 10 s |
| `votePoll`, `closePoll`, `pinChat` | 10 per 10 s each |
| Room data writes and configuration | 30 per 10 s |
