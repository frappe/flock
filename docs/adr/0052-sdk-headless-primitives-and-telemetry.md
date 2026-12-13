# 0052: SDK headless primitives and telemetry

Status: accepted

## Context

Framework adapters and custom UIs need active speaker detection, coarse connection quality, composable headless hooks, and clean styling primitives without duplicating WebRTC stats polling or signaling logic. Adaptive video delivery for visible camera tiles is governed by `0051-adaptive-gallery.md` (`packages/core/src/adaptive-delivery.ts`).

## Decision

- **Server `activeSpeakers` broadcast (`packages/server/src/index.ts`, `packages/server/src/selection.ts`):** `reconcileActiveSpeakers` ranks live unpaused audio producers via `AudioSelection.rankActive()`, deduplicates by connection (top 8, loudest first), and broadcasts `{ event: "activeSpeakers", data: { speakers } }` only on change with a 250 ms throttle (immediate on silence clear).
- **Zero-IPC `ConnectionQuality` (`packages/core/src/media-health.ts`):** `computeConnectionQuality` derives a `0..4` score (`unknown`, `poor`, `fair`, `good`, `excellent`) from already-fetched transport/sender `RTCStatsReport` rows (RTT, per-stream delta packet loss, `remote-inbound-rtp` `fractionLost`, jitter), local producer scores, and `MediaHealth` path states with zero extra `getStats()` calls or RPCs, resetting to `unknown` on `reset()` / `stop()`.
- **Headless `Call` & `MeetingSession` ergonomics (`packages/core/src/index.ts`, `packages/core/src/session.ts`):** Expose `activeSpeakers` and `connectionQuality` with referential stability on unchanged slices, add `MeetingSession.clearError()`, make `MeetingSession.devices()` SSR-safe, re-export `AdaptiveDeliveryController` / `AdaptiveDeliveryOptions` for React/Vue `useAdaptiveDelivery` and headless hooks, and unwrap CJS default exports when dynamically importing `mediasoup-client` for Vite dev interop.
- **Styling & DOM hooks:** Framework primitives expose semantic `data-finch-*` attributes and `--finch-*` CSS custom property tokens so host apps can theme or compose layouts without overriding internal selectors.

## Consequences

- React, Vue, and vanilla UIs share one deterministic telemetry and adaptive-delivery core with zero extra WebRTC polling overhead and stable snapshot references.
