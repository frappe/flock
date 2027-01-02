# Flock developer guide

This guide is for application developers who want to add calls to their own product with Flock. Flock provides the media service. Your backend decides who may join. Your frontend uses the Finch SDK.

Status: **alpha, local development only.** Everything here runs on one machine from this repository. Finch packages are published to npm as `alpha` prereleases (see [Install the SDK](#install-the-sdk)). Their APIs may change before a stable release. The backend HTTP API is protocol 1 and does not yet have a published compatibility promise.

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
| `@frappe/finch` | Framework-free `Call`. The old `Call` and `MeetingSession` are in `@frappe/finch/legacy` until they are removed |
| `@frappe/finch-react` | React bindings (`CallProvider`, `useMic`, `useParticipants`, `<Video>`) and optional UI (`/ui`, `/style.css`) |
| `@frappe/finch-vue` | Vue 3.5 bindings (`createCallPlugin`, `provideCall`, `useMic`, `useParticipants`, `<Video>`) and optional UI (`/ui`, `/style.css`) |

All packages are licensed MIT and share one version. They are ES modules for browsers. `@frappe/finch` depends on `mediasoup-client` `^3.29.2`. [ADR 0048](../adr/0048-sdk-npm-names.md) explains the names.

Every change to the SDK on `main` publishes all three packages as `0.2.0-alpha.<n>` under the npm tag `alpha`. Install the same version of each:

```bash
npm install @frappe/finch@alpha @frappe/finch-react@alpha
```

### Tarballs from a checkout

To try unpublished changes without a link, build and pack from the repository root (Node 24.21.0, Yarn 1.22.22):

```bash
./scripts/install.sh                 # yarn install, mediasoup worker, build, pack core
node scripts/framework-examples.mjs  # packs all three packages into artifacts/, builds the examples
```

This writes `artifacts/frappe-finch{,-react,-vue}-0.2.0-alpha.0.tgz`. Install them as file dependencies, always together with `@frappe/finch` from the same build:

```bash
npm install /path/to/flock/artifacts/frappe-finch-0.2.0-alpha.0.tgz \
            /path/to/flock/artifacts/frappe-finch-react-0.2.0-alpha.0.tgz
```

After changing SDK source, rebuild (`yarn build`), pack again and reinstall with `npm install --force <tarballs>`. Your lockfile records each tarball's integrity hash, and a rebuilt tarball keeps the same file name, so reinstalling is what refreshes the recorded hash. The examples under [`examples/`](../../examples/) are deliberately outside the Yarn workspaces and consume these tarballs the same way.

### Developing an app against a local Flock checkout

Use this when your app depends on the published packages but you are changing Finch at the same time, for example with Flock as a git submodule of the app.

1. In the Flock checkout, install once and keep the watch build running. It rebuilds each package's `dist/` within a second or two of a change and copies the UI `style.css`:

   ```bash
   yarn install --frozen-lockfile --ignore-scripts
   yarn sdk:watch
   ```

   `--ignore-scripts` skips the media server's native builds, which the SDK does not need. If one watcher stops, `sdk:watch` stops all of them and exits with an error, so restart it rather than trusting a stale `dist/`.

2. In the app, point `node_modules/@frappe/<package>` at `packages/<dir>` in the checkout, one link per Finch package the app uses: `finch` → `core`, `finch-react` → `react`, `finch-vue` → `vue`. Link all of them, so that every Finch package resolves `@frappe/finch` to the same copy:

   Remove the installed package directories first. `ln -sfn` does not replace a real directory: it creates the link inside it and leaves the installed copy in use.

   ```bash
   rm -rf node_modules/@frappe/finch node_modules/@frappe/finch-vue
   ln -sfn "$PWD/flock/packages/core" node_modules/@frappe/finch
   ln -sfn "$PWD/flock/packages/vue" node_modules/@frappe/finch-vue
   ```

3. Linked packages resolve `react` or `vue` from the Flock checkout's own `node_modules`. Tell the bundler to use the app's copy, and pre-bundle `mediasoup-client` through the linked package for the Vite dev server (see [Bundlers](sdk-reference.md#bundlers)):

   ```js
   export default {
     resolve: { dedupe: ["vue"] },
     optimizeDeps: { include: ["@frappe/finch > mediasoup-client"] },
   };
   ```

Run `yarn install` again in the app to drop the links and go back to the published packages.

## What is not covered yet

- Running Flock on a server: see [Self-hosting](../self-hosting.md). Project provisioning through Central is not covered.
- Webhooks, recording, transcription and live captions. These exist for the pilots but are not yet a documented developer surface. See ADRs [0017](../adr/0017-sdk-platform-hooks.md) (webhooks) and [0023](../adr/0023-live-caption-processing.md)–[0026](../adr/0026-shared-stage-recording.md).
- Built-in end-to-end encryption. Requests with `e2ee_required: true` are rejected with `e2ee_unsupported`. Apps can encrypt media themselves with [`onRtpSender` and `onRtpReceiver`](sdk-reference.md#transforming-media) ([ADR 0062](../adr/0062-app-owned-media-encryption.md)).
