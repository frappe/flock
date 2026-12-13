# 0049: Media codecs, ICE-TCP/IPv6 transport, ingress cap, and soft-mute

Status: accepted

## Router codecs and capabilities cache

Router `mediaCodecs` advertise `audio/opus` with `useinbandfec=1` and `usedtx=1` for packet-loss resilience and silence suppression. `audio/red` is omitted because `DirectTransport` captions and transcription consumers do not unbox RED payloads. Video codecs keep `video/VP8` first (preserving default VP8 simulcast) followed by `video/H264` (Baseline `42e01f`, `packetization-mode=1`), `video/VP9` (`profile-id=0`), and `video/AV1` with `x-google-start-bitrate` (default `1500` kbps, clamped `300..5000`). `GET /v1/rtp-capabilities` caches the serialized body and strong SHA-256 `ETag` per gateway instance and handles RFC 9110 `If-None-Match` (`*`, comma lists, and `W/` weak tags); browser SDKs cache under a `v2` key to avoid stale pre-Track-3 capabilities.

## ICE-TCP and IPv6 dual-stack

Production workers enable ICE-TCP alongside UDP (`preferUdp: true`, `enableTcp: true`) on `RTC_PORT..RTC_PORT+workers-1` with matching socket buffer sizes (`recvBufferSize`/`sendBufferSize`) and can opt out via `FLOCK_RTC_TCP=0`. Test fixtures default ICE-TCP off unless `testRtcTcp: true` is passed to avoid unexpected TCP port bindings. Optional IPv6 dual-stack (`RTC_LISTEN_IP6`) requires a non-empty `RTC_ANNOUNCED_IP6` so unroutable `::` ICE candidates are never advertised.

## Default ingress bitrate cap

Send `WebRtcTransport` ingress defaults to `FLOCK_MAX_INCOMING_BITRATE=10_000_000` (10 Mbps; clamped `500_000..25_000_000`, `0` disables) so simultaneous 3-layer camera simulcast, 2-layer screen simulcast, Opus FEC, and RTX fit without SFU throttling.

## Additive soft-mute and batched resume

`produce({ paused })` creates a paused producer on the SFU so publish-while-muted never leaks live frames or attaches captions/transcription prematurely. Owner-checked `pauseProducer` and `resumeProducer` RPCs toggle producer pause state, detach/reattach audio captions and transcription, and broadcast `producerPaused`/`producerResumed` to announced peers; paused audio stays in `audioOwners` so cross-shard pipes forward pause/resume without consumer eviction churn. Soft-muting a camera keeps the local capture track live (camera LED stays on) until an explicit unpublish/stop. `describePublication` always includes boolean `paused`.

`resume` accepts `{ consumerIds }` (1..64 non-empty strings, deduplicated, settled with `Promise.allSettled`) in addition to single `consumerId` to cut join and recovery signaling round-trips.
