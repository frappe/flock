# Pin stock mediasoup without a fork

Ship matching unmodified mediasoup 3.32.1 Node bindings and the verified Linux x64 Worker, with gateway/supervisor deadlines, a hard per-Worker admission cap and stock feedback and audio timing replacing the local patches. Keep Firefox audio and video on separate receive transports on every mediasoup version, since Firefox negotiates transport-cc only for video and unreported audio otherwise reads as loss, and use a transport-scoped allocation recheck for resumed layered video or raised demand, because unchanged-SDK five-second same-Consumer decode passed 5/5 on 3.31.0 and 0/5 on 3.32.1. Shortening enhancement-layer inactivity to 150 ms had increased PLIs and low-frame-rate gaps, so retain stock timing and qualify Worker updates with matched runs. See [ADR 0045](0045-video-simulcast-recovery.md) for silent-layer fallback, keyframe settling, and stock 1,500 ms / +1,000 ms enhancement-layer recovery timings.

`scripts/mediasoup-release.json`'s `bindings.sha256` hashes the POSIX-sorted (`C` locale) `sha256sum`-compatible list of `<sha256>  <relPath>\n` lines across `./package.json` and `./node/lib/**` so upgrades can verify unmodified upstream bindings deterministically.

## Consequences

The version check in `video-layer-recovery.ts` covers only the 3.32-tuned allocation recheck and camera recovery; requalify those before a mediasoup upgrade.

Use priority change and restore for the recheck, allowing 450 ms for rates to settle, a one-second cooldown per receive transport and one follow-up per unresolved idle edge. Shared Firefox receive keeps stock behavior. Under Firefox split receive transports, `receiverPolicy` can announce audio readiness before its `producer` event arrives, so `Call` waits for the publication kind before selecting the dedicated audio vs. video receive transport; `selectedCandidates()` collapses the two split receive transports into a single `recv` pair (preferring the video transport once nominated). Deploy split-capable SDK bundles together with the gateway and size TURN for the additional receive PeerConnection under [ADR 0030](0030-stock-coturn.md).
