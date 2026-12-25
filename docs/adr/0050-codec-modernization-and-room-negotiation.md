# 0050: Codec modernization and room-wide video negotiation

Status: accepted

## Context

ADR 0049 advertised `video/VP8`, `video/H264`, `video/VP9`, and `video/AV1` on mediasoup routers, but clients stayed pinned to VP8. Because Flock's SFU forwards RTP without transcoding, any mismatch between a publisher's codec and a subscriber's or recorder's decode capabilities fails `canConsume`. Negotiation must avoid breaking legacy receivers, prevent cold-start downgrades before capabilities arrive, and reconcile with SVC demand and recording.

## Decision

- **Room-wide strict decode intersection (`packages/server/src/codecs.ts`):** Intersect supported video decode codecs across active subscribers (`subscribe` grant) and attached recorders using mediasoup `ortc.matchCodecs` rules: case-insensitive `mimeType` and `clockRate`, VP9 `profile-id` equality, and H.264 `packetization-mode` plus Constrained Baseline `profile-level-id` compatibility (`42xx` `(iop & 0x4f) === 0x40`, `4dxx` `(iop & 0x8f) === 0x80`, `58xx` `(iop & 0xcf) === 0xc0`, defaulting omitted `profile-level-id` to `42e01f`). Audio-only receivers pass through unconstrained; empty intersections fall back to `['video/VP8']` (or first router video codec).
- **Signaling protocol:** Modern clients opt in via `join({ codecNegotiation: 1, recvRtpCapabilities? })` and report/update receive capabilities via `setReceiveCapabilities` (with `consume` fallback). Replies to `join`/`renew` include `roomVideoCodecs`, and changes broadcast `roomCodecs`. Legacy clients omitting `codecNegotiation: 1` pin to `['video/VP8']`; modern clients without initial `recvRtpCapabilities` wait until `setReceiveCapabilities` or `consume` reports capabilities.
- **Client codec defaults, SVC demand, and live downgrade:** Clients pick preferred publish codecs from `roomVideoCodecs` by source (camera vs screen) and browser, map SVC `producerDemand` alongside `scaleResolutionDownBy`, and live-downgrade retained tracks without releasing capture devices when `roomCodecs` removes the active codec.
- **Recorder capabilities and demand floor:** `acceptRecorder` exposes `onAttach`, `onCapabilities`, and `onClose` hooks into `Room.recorders`. Attached recorders hold room video `producerDemand` at spatial layer 2, feed `snapshot`/`consume` `rtpCapabilities` into room intersection, and receive `codec_unsupported` (skipped per 300 ms poll cycle in `workers/recording/renderer.ts`) while publishers converge.
- **Cold SVC receive allocation:** Under unmodified mediasoup 3.32.1, `RateCalculator::GetRate()` returns empty on the first RTP packet so `SvcProducerStreamManager::ProducerNewRtpStream()` leaves target layers unset until the 1500 ms `SpatialLayersActivityCheckIntervalMs` timer fires. `VideoAllocation` triggers a bounded `80 ms` cold-start priority recheck on unforwarded `svc` Consumers (both on `ready()` with live producer score and on initial `0 -> >0` score edge) and `resume` omits the `100 ms` speculative PLI for `svc` Consumers under `receive332` so the sender's PLI rate limit does not delay the real sync keyframe.
- **Bandwidth floor while video starts:** If no camera picture gets through in about the first second, only audio is flowing, and mediasoup can cut its bandwidth estimate to match (3 Mbit/s fell to about 88 kbit/s). The smallest camera layer then no longer fits, and with no video sent the estimate stays there, so the viewer hears everyone and sees no one until the SDK replaces the transport. `VideoStartFloor` holds the transport's minimum at 600 kbit/s, mediasoup's own default starting estimate, from the moment a layered video Consumer resumes with no other video flowing. It lets go 2 s after the first layer arrives, or after 10 s if none does, so a slow link is not overfilled for longer than that. A permanent minimum was rejected because it would crowd out audio on slow links.

## Consequences

- Homogeneous modern rooms use VP9/AV1/H.264 automatically; mixed or legacy rooms converge cleanly on a common codec (VP8 fallback).
- Late-joining VP8-only peers or recorders trigger bounded live downgrades rather than black tiles or fatal recording errors.
- Active recordings keep publishers at full spatial resolution, trading uplink bitrate during recording for archival quality.
