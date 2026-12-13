# 0052: Default Opus 40 ms packetization (`ptime=40`)

Status: accepted

## Context

Single-core profiling of stock `mediasoup-worker` showed ~75% of worker CPU is spent on per-packet overhead (UDP syscalls, SRTP/OpenSSL wrapper, TWCC/BWE bookkeeping) rather than payload size. Default WebRTC Opus uses 20 ms frames (50 packets/s per speaking participant), which accounts for roughly half of outgoing packets in `grid` calls and nearly all packets in audio-only rooms.

## Decision

1. **Server `routerCodecs`** (`packages/server/src/execution.ts`) advertises `audio/opus` with `{ useinbandfec: 1, usedtx: 1, ptime: 40 }`. `mediasoup` ORTC codec matching ignores Opus parameters, so existing and non-Finch clients negotiate cleanly.
2. **Server `AudioLevelObserver` cadence** (`packages/server/src/execution.ts`) uses two staggered `AudioLevelObserver`s per router with `interval: 460 ms` offset by `230 ms`. `mediasoup-worker` (`AudioLevelObserver::Update`) drops any producer with fewer than 10 packets (`dBovs.count < 10`) in an observer window before resetting counters; at 25 pps (`ptime=40`), a 250 ms window sees only 6–7 packets and never emits volume events, whereas each 460 ms window sees 11–12 packets and the 230 ms stagger preserves sub-second (~250–500 ms) speaker switching.
3. **Browser SDK (`@frappe/finch`)**:
   - `Call` defaults `audioPtime` to `40` (optional `audioPtime?: 20 | 40` override for low-latency/music use cases) and passes `codecOptions: { opusPtime }` when producing `mic`.
   - `mediasoup-client` v3.26 writes `opusPtime` only into `a=fmtp:<pt> ...;ptime=<N>` (honored by Chromium: 50.6 -> 25.3 pps; ignored by Firefox, which requires RFC 4566 media-level `a=ptime:<N>`). Rather than monkey-patching `mediasoup-client` internals in `@frappe/finch`, Firefox support is fixed upstream in `versatica/mediasoup-client` (`this._mediaObject.ptime = opusPtime`); until bumped, Firefox gracefully remains at 50 pps.

## Trade-offs

- Adds +20 ms one-way audio packetization latency (within normal interactive call budgets).
- Single-packet loss spans 40 ms instead of 20 ms; mitigated by Opus in-band FEC (`useinbandfec=1`, already enabled per ADR 0049).
- `AudioTap` (ffmpeg), captions, transcription, and recording (`libopus` 5760-sample decode buffer) decode 40 ms Opus packets transparently via the Opus TOC byte.

## Benchmark (1 core stock `mediasoup-worker`, 0 failures)

| Workload | `ptime=20` (50 pps) | `ptime=40` (25 pps) | UDP pps delta | Worker CPU delta | Capacity/core |
|---|---|---|---|---|---|
| `audio-only` (164p / 480 cons, 3 mics) | 46.8% (26.9u/19.9k), 26,592 pps | 29.1% (17.2u/11.9k), 14,504 pps | -45.5% | -37.8% | +60.8% |
| `grid` (84p / 560 cons, 4x180p + 3 mics) | 42.6% (24.7u/17.9k), 24,593 pps | 37.8% (21.3u/16.5k), 18,499 pps | -24.8% | -11.3% | +12.7% |
| `full` (68p / 448 cons, 4x720p + 3 mics) | 70.2% (39.3u/30.9k), 45,685 pps | 61.1% (35.0u/26.1k), 39,754 pps | -13.0% | -13.0% | +14.9% |
