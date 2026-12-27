# Pin stock mediasoup without a fork

Ship matching unmodified mediasoup 3.34.1 Node bindings and the verified Linux x64 Worker, with gateway/supervisor deadlines, a hard per-Worker admission cap and stock feedback and audio timing replacing the local patches. Keep Firefox audio and video on separate receive transports on every mediasoup version, since Firefox negotiates transport-cc only for video and unreported audio otherwise reads as loss, and use a transport-scoped allocation recheck for resumed layered video or raised demand, because unchanged-SDK five-second same-Consumer decode passed 5/5 on 3.31.0 and 0/5 on 3.32.1. Shortening enhancement-layer inactivity to 150 ms had increased PLIs and low-frame-rate gaps, so retain stock timing and qualify Worker updates with matched runs. See [ADR 0045](0045-video-simulcast-recovery.md) for silent-layer fallback, keyframe settling, and stock 1,500 ms / +1,000 ms enhancement-layer recovery timings.

`scripts/mediasoup-release.json`'s `bindings.sha256` hashes the POSIX-sorted (`C` locale) `sha256sum`-compatible list of `<sha256>  <relPath>\n` lines across `./package.json` and `./node/lib/**` so upgrades can verify unmodified upstream bindings deterministically.

## Consequences

`needsLayerRecovery` in `video-layer-recovery.ts` turns on the allocation recheck, start floor and camera recovery only for the mediasoup minor version they were qualified on. Any other version turns them off without an error, so requalify and update the check with every mediasoup upgrade.

3.34.1 was requalified against 3.32.1 with `mediasoup-client` 3.29.2, eight runs of each combination on one machine. Its layer selection and activity timers are unchanged, and it still needs the workarounds. Median time to the first decoded frame when a camera starts after its viewer:

| Camera | 3.32.1 on | 3.32.1 off | 3.34.1 on | 3.34.1 off |
|---|---|---|---|---|
| Chromium VP9 SVC | 189 ms | 1,650 ms | 187 ms | 1,408 ms |
| Firefox VP8 simulcast | 173 ms | 286 ms | 167 ms | 269 ms |
| Chromium VP8 simulcast | 126 ms | 126 ms | 126 ms | 126 ms |

Joining a live camera and moving from the smallest to the largest layer took about the same time on both versions. These runs did not cover loss, a stalled Firefox layer or pipes between Workers.

Use priority change and restore for the recheck, allowing 450 ms for rates to settle, a one-second cooldown per receive transport and one follow-up per unresolved idle edge. Shared Firefox receive keeps stock behavior. Under Firefox split receive transports, `receiverPolicy` can announce audio readiness before its `producer` event arrives, so `Call` waits for the publication kind before selecting the dedicated audio vs. video receive transport; `selectedCandidates()` collapses the two split receive transports into a single `recv` pair (preferring the video transport once nominated). Deploy split-capable SDK bundles together with the gateway and size TURN for the additional receive PeerConnection under [ADR 0030](0030-stock-coturn.md).
