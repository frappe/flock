# Quickstart

Run Flock on your machine, try the demo call, then build a minimal app of your own: a Node backend that issues grants and a browser page that joins with `@frappe/finch`.

## Prerequisites

- Linux x64. The pinned mediasoup Worker is built for Linux x64 only.
- Node **24.21.0** and Yarn **1.22.22**.
- For the control app: `uv`, Python 3.14, and a MariaDB 11.8 binary distribution (set `CONTROL_MARIADB_HOME`) plus Redis. No Docker or root access.
- A Chromium-based browser or Firefox.

## 1. Start the local stack

From the repository root:

```bash
./scripts/install.sh               # dependencies, mediasoup Worker, build, packed SDK
./scripts/control-bench.sh init    # control app, its own MariaDB/Redis, local credentials
./scripts/dev.sh start             # gateway on 127.0.0.1:7880, demo on 127.0.0.1:7881
./scripts/dev.sh status
```

`dev.sh start` checks its ports before starting and refuses to attach to another process's listener. To run a second stack next to an existing one, override the ports first, for example `SERVER_PORT=7980 DEMO_PORT=7981 RTC_PORT=50600 RTC_MIN_PORT=52500 RTC_MAX_PORT=52599 CONTROL_PORT=8120 CONTROL_DB_PORT=3420 CONTROL_REDIS_PORT=13420`. Export the same values for every `control-bench.sh` and `dev.sh` command.

Stop everything with `./scripts/dev.sh stop` and `./scripts/control-bench.sh stop`. State stays in `.dev/` for the next start.

## 2. Try the demo

Open http://127.0.0.1:7881 in two browser tabs. Use the same room in both and click **Join**. Each tab shows the other's video. The page is [`examples/two-person/src/main.ts`](../../examples/two-person/src/main.ts).

The demo's backend is [`examples/two-person/backend.mjs`](../../examples/two-person/backend.mjs). It admits any local visitor, which is only acceptable for local development.

## 3. Build your own app

Create a directory outside the Flock checkout and add four files.

`package.json`:

```json
{ "name": "my-call", "private": true, "type": "module", "scripts": { "dev": "vite" } }
```

Install the packed SDK and Vite:

```bash
npm install /path/to/flock/artifacts/frappe-finch-0.2.0-alpha.0.tgz vite@6.4.5
```

`backend.mjs` issues grants. It is the only part that sees the backend credential:

```js
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const FLOCK = process.env.FLOCK_URL ?? "http://127.0.0.1:7880";
const { secret } = JSON.parse(readFileSync(process.env.FLOCK_CREDENTIALS, "utf8"));
const headers = { authorization: `Bearer ${secret}`, "content-type": "application/json" };

async function flock(path, body) {
  const response = await fetch(FLOCK + path, { method: "POST", headers, body: JSON.stringify(body) });
  const json = await response.json();
  if (!response.ok) throw Object.assign(new Error(json.message), { status: response.status, body: json });
  return json;
}

createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/join-token") { res.writeHead(404).end(); return; }
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { room, clientId, name } = JSON.parse(raw);
    // Replace with your own authentication. Here every browser tab is its own Subject.
    const subject = clientId;
    const session = await flock("/v1/sessions/ensure", { room, operation_id: crypto.randomUUID() });
    const grant = await flock("/v1/grants", {
      room, subject, display_name: name,
      session: session.session, incarnation: session.incarnation,
    });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(grant));
  } catch (error) {
    res.writeHead(error.status ?? 400, { "content-type": "application/json" })
      .end(JSON.stringify(error.body ?? { code: "invalid_request", message: "Bad request" }));
  }
}).listen(3000, "127.0.0.1", () => console.log("backend on http://127.0.0.1:3000"));
```

`vite.config.js` serves the page and forwards `/join-token` to your backend:

```js
export default {
  // @frappe/finch loads mediasoup-client, which has CommonJS dependencies, lazily. Pre-bundle it for the dev server.
  optimizeDeps: { include: ["mediasoup-client"] },
  server: {
    port: 5173,
    proxy: { "/join-token": "http://127.0.0.1:3000" },
  },
};
```

`index.html`:

```html
<!doctype html>
<meta charset="utf-8">
<title>My call</title>
<input id="room" value="hello">
<button id="join">Join</button>
<button id="mute">Mute</button>
<button id="camera">Camera</button>
<button id="leave">Leave</button>
<p id="status">idle</p>
<div id="people"></div>
<script type="module" src="/src/main.ts"></script>
```

`src/main.ts`:

```ts
import { Call, CallError, type GrantRequest, type JoinGrant } from "@frappe/finch";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const call = new Call();
const videos = new Map<string, { element: HTMLVideoElement; detach: () => void }>();

async function fetchGrant(room: string, { clientId, signal }: GrantRequest): Promise<JoinGrant> {
  const response = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, clientId, name: "Guest" }),
    signal,
  });
  if (response.status === 403) throw new CallError("access_denied", "You cannot join this call");
  if (!response.ok) throw new Error(`Grant request failed with ${response.status}`);
  return response.json();
}

call.subscribe(() => {
  const { status, error, mic, participants } = call.snapshot;
  $("status").textContent = error?.message ?? status;
  $("mute").textContent = mic.muted ? "Unmute" : "Mute";
  const present = new Set(participants.map((person) => person.id));
  for (const [id, video] of videos) {
    if (present.has(id)) continue;
    video.detach();
    video.element.remove();
    videos.delete(id);
  }
  for (const { id } of participants) {
    if (videos.has(id)) continue;
    const element = document.createElement("video");
    element.width = 320;
    $("people").append(element);
    videos.set(id, { element, detach: call.video.attach(element, id) });
  }
});

$("join").onclick = () => {
  const room = $<HTMLInputElement>("room").value;
  void call.join({ getGrant: (request) => fetchGrant(room, request), mic: true, camera: true });
};
$("mute").onclick = () => void call.mic.toggleMute();
$("camera").onclick = () => void call.camera.toggle();
$("leave").onclick = () => void call.leave();
window.addEventListener("pagehide", () => void call.leave());
```

The SDK plays the audio, picks a video quality that fits each element, renews the grant and reconnects. A failed action shows up in `snapshot.error`, so the click handlers do not catch anything.

Run it:

```bash
FLOCK_CREDENTIALS=/path/to/flock/.dev/data/backend-alpha.json node backend.mjs &
npm run dev
```

Open http://localhost:5173 in two tabs and click **Join** in each.

## What to change before real users

The quickstart takes shortcuts that are only acceptable on your own machine:

- **Authenticate users.** Derive the Subject from your own login, not from a random ID or a browser-supplied value. Decide `role` and `actions` on the server ([Grant flow](grant-flow.md#post-v1grants)).
- **Use HTTPS.** Browsers only allow the camera and mic on HTTPS pages and `localhost`. The signaling URL in the grant must then start with `wss://`. To check `Origin` or hide the gateway, [proxy signaling](grant-flow.md#proxying-signaling).
- **Explain why a call ended.** Show a useful message for each `snapshot.endReason` and for the codes in [Errors and limits](errors-and-limits.md).
- **Use one endpoint per tab.** Once `subject` is your user's ID, pass `clientId` as the grant's `endpoint`. Otherwise a second tab replaces the first.

For React or Vue, use the framework bindings. See [SDK reference](sdk-reference.md#react) and the [`examples/react-meeting`](../../examples/react-meeting/) and [`examples/vue-meeting`](../../examples/vue-meeting/) apps.
