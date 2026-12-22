# Decode live speech once per Producer with Silero VAD gating and zero audio replay

`packages/live-speech` runs continuous Opus-to-PCM decoding and Silero VAD gating for streaming STT captions ([ADR 0023](0023-live-caption-processing.md), [ADR 0024](0024-processing-workers.md)) while protecting STT metering accuracy, bounding backpressure, and preventing leaked decoder processes.

## Single decode, parent-death fencing, and backpressure

- **One decode per Producer**: `AudioTap` spawns one `ffmpeg` decoder per active Producer (up to `32` concurrent taps) decoding RTP Opus into `24 kHz` mono s16le PCM (`2,400`-sample / `100 ms` chunks), tagging sample offsets relative to the tap independent of downstream STT response timing. Each consumer registers an independent bounded queue (`96 KiB`); if a slow sink fills its queue or socket `bufferedAmount > 1 MiB`, only that sink detaches (`overloaded`) without stalling the shared decoder or other sinks.
- **Parent-death fencing (`pdeathsig-exec`)**: Because Node.js `child_process.spawn` does not expose Linux `PR_SET_PDEATHSIG`, `AudioTap` launches `ffmpeg` via a compiled C helper (`pdeathsig-exec`) that installs `prctl(PR_SET_PDEATHSIG, SIGKILL)`, verifies `getppid()` matches the spawning Node PID (closing the fork-to-`prctl` race window), and `execvp`s `ffmpeg`. If the live-speech worker is killed with `SIGKILL`, the kernel terminates `ffmpeg` immediately without requiring a Python runtime per decoder.
- **Decoder-failure transport fencing**: If `AudioTap` fails to open or exits unexpectedly while unstopped, `LiveSpeechStream` emits `unavailable` and aborts its `transport` signal so the stream is retired rather than reusing a broken decoder; a fresh room attempt provisions a new tap.

## Zero replay across reconnects and Silero VAD pipeline

- **No audio replay and single monotone usage counter**: Each `CaptionProcessor` attempt is bounded and ephemeral, and opens only when a speaker talks ([ADR 0058](0058-hosted-captions-connect-on-speech.md)). When an upstream STT WebSocket drops or expires, `CaptionConnection` discards audio still waiting for that attempt and **never** replays prior PCM segments across attempts, so transient STT reconnects cannot double-bill transcription seconds. `LiveSpeechStream` preserves a single cumulative `total` sample counter across upstream reconnects to keep Control metering monotone per attempt.
- **Private 24→16 kHz FIR for Silero VAD only**: `VadResampler` applies a causal 63-tap Blackman-windowed low-pass FIR filter to downsample `24 kHz` PCM to `16 kHz` exclusively for `SileroSpeechDetector`; raw `24 kHz` PCM goes to STT untouched.
- **Shared ONNX CPU session and latched circuit breaker**: `SileroSpeechDetector` shares one SHA-256-verified 1-thread CPU `onnxruntime-node` session while isolating RNN state (`Float32Array(256)`), context (`64` samples), resampler history, and hysteresis (`0.5` start / `0.35` continue) per Producer. An inference failure latches module-wide `runtimeFailure` so subsequent setup fails synchronously through recovery backoff instead of thrashing inference at audio rate.
- **Pre-roll, tail, and DTX finalization**: `SpeechGate` retains up to `3` pre-roll frames before speech onset, continues forwarding up to `28,800` bytes (`600 ms`) of trailing audio after speech ends, splits segments exceeding `2,880,000` bytes (`60 s`), and finalizes via `idle()` after `1,200 ms` of DTX inactivity without synthesizing silence frames into STT.

We rejected per-subscriber `ffmpeg` spawns (CPU waste), replaying buffered audio on STT reconnect (double metering), and invoking `python3 -c` per tap (`python3` runtime dependency and fork overhead).

## Consequences

Decoders never leak on worker crash, STT reconnects are billing-safe, and VAD suppresses idle silence traffic to the streaming recognizer while keeping full-bandwidth 24 kHz speech intact.
