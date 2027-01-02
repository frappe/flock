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

Open http://127.0.0.1:7881 in two browser tabs. Use the same room in both, click **Join**, then **Camera** and **Mic**. Each tab shows the other's video.

http://127.0.0.1:7881/call is the same demo on the new `Call` from `@frappe/finch` ([source](../../examples/two-person/src/call.ts)). The [Call API specification](../specs/sdk-call-api.md) describes it. The rest of this page still uses the old `Call` from `@frappe/finch/legacy`.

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
    const { room, name } = JSON.parse(raw);
    // Replace with your own authentication. Here every visitor becomes a new Subject.
    const subject = crypto.randomUUID();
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

`vite.config.js` serves the page and forwards `/join-token` to your backend and `/signal` to the gateway:

```js
export default {
  // @frappe/finch loads mediasoup-client, which has CommonJS dependencies, lazily. Pre-bundle it for the dev server.
  optimizeDeps: { include: ["mediasoup-client"] },
  server: {
    port: 5173,
    proxy: {
      "/join-token": "http://127.0.0.1:3000",
      "/signal": { target: "ws://127.0.0.1:7880", ws: true },
    },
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
<button id="camera">Camera</button>
<button id="mic">Mic</button>
<button id="leave">Leave</button>
<p id="status">idle</p>
<video id="local" autoplay playsinline muted width="240"></video>
<div id="remote"></div>
<script type="module" src="/src/main.ts"></script>
```

`src/main.ts`:

```ts
import { Call } from "@frappe/finch/legacy";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const call = new Call();

call.onStateChange = (state) => ($("status").textContent = state);
call.onError = (error) => ($("status").textContent = `${error.name}: ${(error as { code?: string }).code}`);
call.onTrack = (track, producerId) => {
  const element = document.createElement(track.kind === "video" ? "video" : "audio");
  element.id = producerId;
  element.autoplay = true;
  element.srcObject = new MediaStream([track]);
  $("remote").append(element);
};
call.onTrackClosed = (producerId) => document.getElementById(producerId)?.remove();

$("join").onclick = async () => {
  const response = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: $<HTMLInputElement>("room").value, name: "Guest" }),
  });
  const grant = await response.json();
  if (!response.ok) throw new Error(`${grant.code}: ${grant.message}`);
  await call.connect(new URL("/signal", location.href.replace(/^http/, "ws")).href);
  await call.join(grant);
};
$("camera").onclick = async () => {
  $<HTMLVideoElement>("local").srcObject = new MediaStream([await call.publishCamera()]);
};
$("mic").onclick = () => call.publishMic();
$("leave").onclick = () => call.leave();
window.addEventListener("pagehide", () => void call.leave());
```

Run it:

```bash
FLOCK_CREDENTIALS=/path/to/flock/.dev/data/backend-alpha.json node backend.mjs &
npm run dev
```

Open http://localhost:5173 in two tabs, click **Join**, then **Camera** and **Mic** in each. Each tab plays the other's video.

## What to change before real users

The quickstart takes shortcuts that are only acceptable on your own machine:

- **Authenticate users.** Derive the Subject from your own login, not from a random ID or a browser-supplied value. Decide `role` and `actions` on the server ([Grant flow](grant-flow.md#post-v1grants)).
- **Proxy signaling in your server.** The Vite proxy is for development. In production your server forwards only `/signal`, checks `Origin`, and serves over HTTPS/WSS ([Proxying signaling](grant-flow.md#proxying-signaling)).
- **Renew authority.** Grants last at most five minutes. Pass `recovery: { freshGrant }` to `new Call(...)` so the SDK fetches fresh grants from your `/join-token` and renews in place ([SDK reference](sdk-reference.md#options)).
- **Handle errors by code.** Show useful messages for `removed`, `room_full`, `lobby_denied` and the other codes in [Errors and limits](errors-and-limits.md).
- **Use one endpoint per device.** If one user can join from two tabs, pass a distinct `endpoint` when issuing each grant, or the second join replaces the first.

For React or Vue, use `MeetingSession` and the framework bindings instead of `Call`. See [SDK reference](sdk-reference.md#react) and the [`examples/react-meeting`](../../examples/react-meeting/) and [`examples/vue-meeting`](../../examples/vue-meeting/) apps.
