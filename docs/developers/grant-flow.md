# Grant flow and backend API

Your backend admits participants. It authenticates its own user, chooses the Room, Subject and permissions, and asks Flock for a single-use **grant**. The browser presents that grant over signaling. Flock never trusts project, room or subject values sent by the browser.

All routes on this page are served by the gateway at `http://127.0.0.1:$SERVER_PORT` (default `7880`, loopback only). They are protocol 1. With several gateways, send them to the one running with `FLOCK_GATEWAY_MODE=api`; a `media` gateway answers only `/v1/rtp-capabilities`.

## Credentials

Each Project has a backend credential: a 64-character hex secret sent as `Authorization: Bearer <secret>`. The gateway derives the Project from it. You cannot select another Project by putting it in a request body.

On the local stack, `./scripts/control-bench.sh init` (also run by `./scripts/dev.sh start`) creates two Projects, `alpha` and `beta`, and writes their credentials to `.dev/data/backend-alpha.json` and `.dev/data/backend-beta.json` (mode 0600):

```json
{"id": "alpha", "secret": "<64 hex characters>"}
```

Read the secret on the server only. Never bundle it, serve it or log it. Use `beta` to check that your app cannot reach `alpha`'s rooms.

## The join sequence

1. The browser asks **your** endpoint for access, for example `POST /join-token` with the room it wants.
2. Your backend authenticates the user and decides the Subject (a stable ID for that user in your app) and their permissions.
3. Your backend calls `POST /v1/sessions/ensure` for the Room to get the live Media Session.
4. Your backend calls `POST /v1/grants` with the room, subject and the session returned in step 3.
5. Your backend returns the grant JSON to the browser unchanged.
6. The browser opens the `/signal` WebSocket (through your server) and calls `join(grant)`.

Do steps 3–5 again for every join, rejoin and SDK renewal. A grant is consumed when the gateway admits it, and a second use fails with `grant_replayed`.

Minimal Node backend (Node 20 or later, for global `fetch` and `crypto`):

```js
import fs from "node:fs";

const FLOCK = "http://127.0.0.1:7880";
const { secret } = JSON.parse(fs.readFileSync(".dev/data/backend-alpha.json", "utf8"));
const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };

async function issueGrant(room, subject) {
  const ensured = await fetch(`${FLOCK}/v1/sessions/ensure`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ room, operation_id: crypto.randomUUID() }),
  });
  const session = await ensured.json();
  if (!ensured.ok) throw Object.assign(new Error(session.message), { status: ensured.status, code: session.code });

  const issued = await fetch(`${FLOCK}/v1/grants`, {
    method: "POST", headers: auth,
    body: JSON.stringify({ room, subject, session: session.session, incarnation: session.incarnation }),
  });
  const grant = await issued.json();
  if (!issued.ok) throw Object.assign(new Error(grant.message), { status: issued.status, code: grant.code });
  return grant; // pass to the browser as-is
}
```

The shared demo backend [`examples/two-person/backend.mjs`](../../examples/two-person/backend.mjs) implements this sequence. It also shows the `/signal` proxy and `Origin` check.

## Proxying signaling

The browser needs a WebSocket URL that reaches the gateway's `/signal` path. Because the gateway binds `127.0.0.1`, a server in front of it forwards the WebSocket upgrade:

- Forward **only** `/signal`. Never expose `/v1/*` to browsers.
- Check the `Origin` header against your app's origins before forwarding. The gateway does not do this check for you.
- The grant travels inside the `join` message, never in the URL. Do not add it as a query parameter.
- Use `wss://` when your page is served over HTTPS.

Each grant names the WebSocket URL to connect to in `signaling_url`. With several Media Nodes it names the node that runs the session. Browsers must then connect to that URL, so connect them directly or forward each one to the node its grant names. Finch connects to this URL and takes no other. If you proxy signaling, set `FLOCK_SIGNALING_URL` on your Flock to your proxy's address.

## Endpoints

Every endpoint takes and returns JSON. Request bodies are limited to 8,192 bytes. Room, Subject and endpoint names must match `[a-zA-Z0-9_-]{1,80}`.

### `POST /v1/sessions/ensure`

Returns the Room's active Media Session, creating the Room and a session if needed.

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `room` | string | yes | Your room reference |
| `operation_id` | string, 1–80 chars | yes | Idempotency key. See [Idempotency](#idempotency) |
| `caption_title` | string, ≤ 160 chars | no | Advisory meeting title for captions |
| `e2ee_required` | boolean | no | `true` is rejected with `e2ee_unsupported` |

Response:

```json
{"project": "alpha", "room": "standup", "session": "<opaque id>", "incarnation": 1, "status": "active"}
```

While the session is active, every call returns the same session (`caption_title` is write-once backfillable while still empty on an active session; subsequent non-empty titles do not overwrite it). After the session has ended, `ensure` starts the next incarnation (`incarnation` + 1). A session that stays empty ends by itself: see [Empty sessions](#empty-sessions). While a session is still shutting down, `ensure` fails with `session_ending`. Retry after a short delay.

### `POST /v1/grants`

Issues a single-use participant grant.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `room` | string | required | Must match the session's room |
| `subject` | string | required | Your stable user ID. One Subject can hold several connections |
| `session`, `incarnation` | string, integer | none | From `sessions/ensure`. Required once the room is past incarnation 1 (`session_required`). Always send them |
| `ttl` | integer seconds, 1–300 | `300` | Time the grant (and the connection authority it creates) stays valid |
| `actions` | string array | `publish_audio`, `publish_video`, `publish_screen`, `subscribe` | Permissions; see below. An unknown value fails with `invalid_actions` |
| `endpoint` | string | the subject | Identifies one device or tab of the Subject. Used by `close_endpoint` |
| `display_name` | string, 1–120 chars after trimming | the subject | Shown to other participants |
| `role` | `host`, `cohost`, `member`, `guest` | `member` | The Subject's first role in the Room sticks. Only one Subject can be `host` |
| `meeting_type` | `open` or `restricted` | room stays `open` | Only accepted with `role: "host"` |
| `approved` | boolean | `false` | With `role: "member"`, pre-approve the Subject for a restricted room |
| `operation_id` | string, 1–80 chars | random | Idempotency key |
| `e2ee_required` | boolean | `false` | `true` is rejected with `e2ee_unsupported` |

Actions:

| Action | Allows |
| --- | --- |
| `publish_audio` | Publishing a microphone |
| `publish_video` | Publishing a camera (without an explicit `screen` source assertion, video also requires `publish_screen`) |
| `publish_screen` | Publishing a screen share |
| `subscribe` | Receiving other participants' media |
| `moderate_hands` | Lowering other participants' raised hands, and host-only chat actions (polls, pinning) for grants issued without `role` |
| `read_data`, `send_data`, `manage_data` | Reading, writing and configuring [room data](sdk-reference.md#room-data). `manage_data` requires `role` `host` or `cohost` (`action_denied` otherwise) |
| `use_captions` | Live captions |

Response (pass it to the SDK unchanged):

```json
{"token": "<opaque>", "project": "alpha", "room": "standup", "session": "<opaque id>",
 "incarnation": 1, "protocol": 1, "lobbyProtocol": 1,
 "signaling_url": "wss://flock.example.com/signal"}
```

`signaling_url` is the node that runs the session when there are several Media Nodes, and the `FLOCK_SIGNALING_URL` of your Flock otherwise. It is missing if that setting and `FLOCK_DOMAIN` are both empty.

Admission rules for roles:

- In an `open` room, everyone is admitted on join.
- In a `restricted` room, `host`, `cohost` and pre-approved members are admitted. Other Subjects wait in the lobby until a host or cohost admits or denies them (`Call.decideLobby`). A denied Subject receives `lobby_denied`.
- A banned Subject cannot get a grant (`subject_banned`). An ended Room cannot issue grants (`room_ended`).

### `POST /v1/sessions/get`

Reads the current session without creating one: `{"room": "standup"}` returns the session object, or `null` if the Room has no session yet. The Room itself must exist (`not_found` otherwise). Pass `"retire_idle": true` to end an active session that has no live media and whose last grant expired more than 60 seconds ago.

#### Empty sessions

Flock ends a session about 75 seconds after it becomes empty, and sends `room_ended` if the Project has a webhook. You do not need a cleanup job. A session is empty when no gateway is running media for it and it has no unused grant that is still valid.

- Someone whose connection drops keeps their place for 75 seconds first, so `room_ended` can come about 2.5 minutes after the last person vanished.
- An unused grant keeps the session open until it expires, at most 5 minutes.
- A session that nobody joins ends the same way, so call `ensure` when someone is about to join. Calling `ensure` restarts the 75 seconds. To only look at the session, use `get`.
- To end a call sooner, use `/v1/sessions/end`.

If a grant request fails with `session_ended`, call `ensure` again with a new `operation_id` and use the session it returns. Use the time of the last `participant_left`, not of `room_ended`, to work out how long a call lasted.

### `POST /v1/sessions/end`

Ends the active session and revokes all of its connections.

```json
{"room": "standup", "session": "<opaque id>", "operation_id": "<idempotency key>"}
```

`session` must be the current session (`scope_mismatch` otherwise). The response contains the session, `"accepted": true` and the revoked connection IDs. Its `status` is `ending` while media is still being stopped, or `ended` if nothing was running. Connected clients are closed with `session_ended`. The Room stays open: the next `sessions/ensure` starts a new incarnation once shutdown completes. Grants that name the old session then fail with `scope_mismatch`.

### `POST /v1/moderation`

Applies a moderation command. Body fields: `kind`, `room`, `operation_id` (required), plus `subject`, `session` and `endpoint` depending on `kind`.

| `kind` | Effect | Needs |
| --- | --- | --- |
| `remove_participant` | Revokes every connection of `subject` in the session. The Subject may join again with a new grant | `subject`; `session` after incarnation 1 |
| `close_endpoint` | Revokes one device of `subject` and blocks new grants for that endpoint in this session | `subject`, `endpoint`, `session` |
| `ban_subject` | Revokes and bans `subject` from the Room | `subject` |
| `spotlight` | Sets (or with `subject: null`, clears) the spotlighted participant | `subject` in the session |
| `end_room` | Ends the Room permanently. No later session or grant | none |

The response is a receipt with `accepted: true` and the affected `connections`. Removal of live media is asynchronous: poll `GET /v1/operations/:operation_id` to observe enforcement delivery.

Hosts can also moderate from the browser with `Call.moderateParticipant` and `Call.setRole`.

### `GET /v1/operations/:operation_id`

Returns `{"status": "accepted", "result": {...}, "enforcement": {...} | null}` for an operation this Project issued. `enforcement.delivered_at` is set once the gateway has acknowledged the command.

### `GET /v1/projects/:project/rooms/:room`

Returns `{"project": "alpha", "id": "standup", "participants": 2}`. `participants` counts the connections in the Room's current session, on whichever gateway runs it. `:project` must be the credential's own Project (`scope_mismatch` otherwise). An unknown room returns `not_found`.

### `POST /v1/recording/content-share`

Shows a card in the recording for something your app shares outside Flock, such as a document. Flock's recorder cannot see it, so it draws the title, the sharer's name and the kind in the main tile. A real screen share takes that tile instead.

```json
{"session": "…", "sequence": 1797940789600, "share": {"title": "Plan", "sharer_name": "Ana", "kind": "document"}}
```

- `kind` is `document`, `spreadsheet`, `presentation` or `whiteboard`. `title` has up to 200 characters and `sharer_name` up to 140.
- `"share": null` removes the card.
- `sequence` is a whole number that grows with each change, such as a timestamp. An older one is ignored.
- A card lapses after 90 seconds. Send it again every 30 seconds while the share is open. This also covers a recording that starts later.

### Other routes

`/v1/rooms/ensure`, `/v1/rooms/policy`, `/v1/rooms/manage`, `/v1/webhooks` and the recording and transcription routes exist for the pilots. They are not covered here yet.

## Idempotency

Commands with an `operation_id` are idempotent per Project. Repeating the same `operation_id` with an identical body returns the original result, even if the state has changed since then. Reusing an `operation_id` with a different body fails with `operation_conflict`. Generate a fresh ID (for example `crypto.randomUUID()`) for each new intent, and reuse it only to retry that intent after a timeout.

For `sessions/ensure` this matters: a replayed `operation_id` returns the session it returned the first time, even if that session has since ended.

## Error responses

Errors are JSON `{"code": "<machine code>", "message": "<text>"}`:

| HTTP status | Meaning |
| --- | --- |
| `400` | Malformed request (for example invalid JSON); `code` is `invalid_request` |
| `403` | The request was refused. Read `code`: it can be a credential, scope, validation or state error |
| `404` | `not_found`: unknown route, room or operation |
| `422` | `e2ee_unsupported` |

Act on `code`, not on the status. See [Errors and limits](errors-and-limits.md#backend-api-codes).

## Lifetime and renewal

- A grant must be presented before its `ttl` ends (`grant_expired`). The connection authority it creates expires at the same moment.
- To stay in a call longer than the grant, configure SDK `recovery.freshGrant`. The SDK then calls your backend for a fresh grant 30 seconds before expiry (halfway through the remaining time for shorter grants) and renews in place. Without it, the call is closed when authority expires.
- The fresh grant must target the same session and incarnation (`scope_mismatch` otherwise). Calling `sessions/ensure` again returns the same active session, so the same backend function works for joins and renewals.

Details: [SDK lifecycle and authority](../specs/stability-sdk-lifecycle.md).
