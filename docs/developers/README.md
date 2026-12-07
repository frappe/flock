# Flock developer guide

This guide is for application developers who want to add calls to their own product with Flock. Flock provides the media service. Your backend decides who may join. Your frontend uses the Finch SDK.

Status: **alpha, local development only.** Everything here runs on one machine from this repository. Finch packages are not yet on npm. You install them from tarballs packed from this checkout (see [Install the SDK](#install-the-sdk)). Package names, versions and the publishing process may change before a public release. The backend HTTP API is protocol 1 and does not yet have a published compatibility promise.

| Page | Read it when |
| --- | --- |
| [Quickstart](quickstart.md) | You want a working two-tab call and a minimal app of your own |
| [Grant flow and backend API](grant-flow.md) | You are writing the backend that admits participants |
| [SDK reference](sdk-reference.md) | You are building the browser client in plain TypeScript, React or Vue |
| [Errors and limits](errors-and-limits.md) | Something failed, or you need to size inputs and rates |

## How the parts fit

```text
 Browser (Finch SDK)          Your backend                    Flock gateway (loopback :7880)
 ───────────────────          ────────────                    ─────────────────────────────
 1. POST /join-token  ───────▶ authenticate the user
                              2. POST /v1/sessions/ensure ───▶ create or select the live session
                              3. POST /v1/grants          ───▶ single-use grant (≤ 5 min)
              ◀───────────── 4. return the grant JSON
 5. WebSocket /signal ───────▶ proxy /signal only ──────────▶ join with the grant, then media
```

- The **backend credential** (a Bearer secret scoped to one Project) stays on your server. The browser never sees it.
- A **grant** is an opaque, single-use token for one Subject in one Room and one Media Session incarnation. Grants last at most five minutes. Get a new grant for every join, rejoin and renewal.
- The gateway listens on `127.0.0.1` only. Your server proxies the browser's `/signal` WebSocket to it and checks `Origin` before doing so. It must not expose the `/v1/*` backend API to browsers.
- Media flows directly between the browser and the gateway's UDP ports (or through TURN). It does not pass through your backend.

Vocabulary (Project, Room, Media Session, Subject, Grant, Participant Connection) follows the [glossary](../../GLOSSARY.md).

## Install the SDK

| Package | Use |
| --- | --- |
| `@finch/core` | Framework-free `Call` and `MeetingSession` classes |
| `@finch/react` | `MeetingProvider`, `useMeeting`, `useTrack` (React 19) |
| `@finch/vue` | `createMeetingPlugin`, `provideMeeting`, `useMeeting`, `useTrack` (Vue 3.5) |
| `@finch/react-ui`, `@finch/vue-ui` | Ready-made meeting components and `style.css` |

All packages are version `0.1.0` and licensed MIT. They are ES modules for browsers. `@finch/core` depends on `mediasoup-client` 3.18.8.

Build and pack them from the repository root (Node 24.21.0, Yarn 1.22.22):

```bash
./scripts/install.sh                 # yarn install, mediasoup worker, build, pack core
node scripts/framework-examples.mjs  # packs all five packages into artifacts/, builds the examples
```

This writes `artifacts/finch-{core,react,vue,react-ui,vue-ui}-0.1.0.tgz`. Install them into your app as file dependencies, always together with `@finch/core` from the same build:

```bash
npm install /path/to/flock/artifacts/finch-core-0.1.0.tgz \
            /path/to/flock/artifacts/finch-react-0.1.0.tgz \
            /path/to/flock/artifacts/finch-react-ui-0.1.0.tgz
```

After changing SDK source, rebuild (`yarn build`), pack again and reinstall with `npm install --force <tarballs>`. Your lockfile records each tarball's integrity hash, and a rebuilt tarball keeps the same file name, so reinstalling is what refreshes the recorded hash. The examples under [`examples/`](../../examples/) are deliberately outside the Yarn workspaces and consume these tarballs the same way.

## What is not covered yet

- Production hosting: HTTPS/WSS termination, NAT and firewall qualification, and project provisioning through Central. See the [service spec](../specs/spec.md) and [TURN and public development](../adr/0002-turn-public.md).
- Webhooks, recording, transcription and live captions. These exist for the pilots but are not yet a documented developer surface. See ADRs [0017](../adr/0017-sdk-platform-hooks.md) (webhooks) and [0023](../adr/0023-live-caption-processing.md)–[0026](../adr/0026-shared-stage-recording.md).
- End-to-end encryption. Requests with `e2ee_required: true` are rejected with `e2ee_unsupported` ([ADR 0031](../adr/0031-e2ee-deferred.md)).
