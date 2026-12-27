# Recover stalled simulcast layers with silent-layer fallback and bounded hysteresis

With unmodified stock mediasoup 3.32.1 and 3.34.1 ([ADR 0027](0027-mediasoup-fork.md)), a sender can stall an upper simulcast layer (especially Firefox camera encodings) or delay enhancement-layer restoration after keyframe loss without the Worker automatically stepping down or settling within short turnarounds.

## Silent-layer fallback and receive-side settling

- **SimulcastIngress tracking**: For Firefox multi-encoding simulcast camera Producers, `VideoAllocation.watchFirefoxCamera` attaches a `SimulcastIngress` monitor sampling `producer.getStats()` every `75 ms`. It counts new media packets as `stat.packetCount - stat.packetsRepaired` because mediasoup includes RTX retransmissions in `packetCount` and stale RTX is not new video frames. A layer is live when `score > 0` and fresh packets arrived within `150 ms` (`2 * sampleMs`). If an active higher layer goes silent for `300 ms` (`silenceMs`) while a lower layer is live and non-suspended, `SimulcastIngress` records a temporary fallback ceiling for `cooldownMs` (`1000 ms`) and restores only after the higher layer remains continuously live past `cooldownMs` for `settleMs` (`450 ms`).
- **Silent-layer ceiling and keyframe avoidance**: `VideoAllocation.dispatchFallback` caps `consumer.setPreferredLayers` while `suspendedLayer` is active—even during a transition with no `currentLayers` while waiting on a keyframe—and omits explicit `consumer.requestKeyFrame()`, because changing mediasoup target layers already triggers a keyframe request for the target layer whereas `requestKeyFrame()` would also request the dead current layer.
- **Allocation rechecks and timing bounds**:
  - `VideoAllocation.trackUpshift` treats missing `currentLayers` before the first `layerschange` event as spatial layer `0` (ordinary base-encoding startup).
  - After a spatial-layer upshift notification (`consumerLayers`) in `Call`, the SDK waits `500 ms` before requesting a keyframe so simulcast feedback settles and delta frames do not consume an early PLI; subsequent spatial transitions reset the `500 ms` window, temporal-only updates do not, and at most one keyframe request stays in flight per Consumer while `MediaHealth` retains its own recovery ladder.
  - Async priority rechecks in `VideoAllocation.check()` verify `observation.idle === idle` after `await reallocate()` so concurrent events cannot lose or revive a cancelled idle edge.
  - Under unmodified mediasoup 3.32.1, native enhancement-layer inactivity takes `1,500 ms`, followed by a single PLI retry `1,000 ms` later; the matched browser qualification budget for falling back to a live lower layer is `2,000 ms`. On Firefox senders before RTCP Sender Reports arrive, the high and low RTP clocks start at distinct offsets rather than synchronized timestamps.

## Keyframe requests are spaced 330 ms apart

Browsers built on libwebrtc ignore a keyframe request that arrives within 300 ms of the last one. mediasoup then waits 1,000 ms before it asks again, so when two people opened the same camera moments apart, the second often waited over a second. The gateway passes `keyFrameRequestDelay: 330` to mediasoup for every video Producer: the first request goes out at once, and one that follows on the same stream waits until the browser will accept it. Before, only Firefox cameras had a delay, and its 250 ms was too short.

We measured calls between two Firefox 146 and one Chromium 145 participants on one machine, with random gaps of 0 to 400 ms between viewers:

| Took over 800 ms | Before | 330 ms | 400 ms |
|---|---|---|---|
| Small to large tile, Chromium camera | 40 of 88 | 0 of 120 | 2 of 120 |
| Small to large tile, Firefox camera | 38 of 88 | 18 of 120 | 18 of 120 |
| First frame after a camera starts | 17 of 114 | 0 of 114 | 3 of 114 |

The slow Firefox switches that remain are probably requests for two different layers close together: mediasoup spaces requests for each stream, while the browser seems to count them for the whole camera.

## Publisher BWE and demand hysteresis

- **Initial outgoing bitrate**: Send WebRtcTransports start with `initialAvailableOutgoingBitrate = 3_000_000` (overriding mediasoup's 600 kbps default) so three-layer camera simulcast can transmit immediately while receiver REMB/TWCC congestion feedback scales bitrate down when constrained.
- **PublisherDemand hysteresis**: `PublisherDemand` forwards aggregate receiver demand to publishers using immediate upshifts and a cancellable `3,000 ms` delayed downshift so transient demand drops or layout switches do not thrash publisher encoders.

We rejected modifying mediasoup Worker C++ timers ([ADR 0027](0027-mediasoup-fork.md)) and triggering `requestKeyFrame()` inside `dispatchFallback` or on every temporal layer change.

## Consequences

Firefox simulcast stalls on upper encodings recover on live lower layers within 2 seconds without starving lower layers with futile PLIs on dead encodings, and gateway/SDK layer hysteresis avoids feedback loops between publisher BWE and receiver selection.
