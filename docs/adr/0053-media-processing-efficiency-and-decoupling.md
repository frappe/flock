# 0053: Media processing efficiency and capture/finalization decoupling

Status: accepted

## Context

Live captioning, transcription VAD, and composite video recording ran with avoidable CPU/memory overhead and coupled recording capture slots to post-capture ffmpeg finalization, while remote TLS workers were blocked by loopback-only URL checks and worker liveness (`jb_recording_worker.seen`) was only refreshed on `claim`.

## Decision

- **Live captions (`packages/server`, `workers/transcription`):** Open caption taps with `{ lowLatency: true }` and cap concurrent tapped microphones via `FLOCK_CAPTION_MAX_SPEAKERS` (default `8`), tapping all microphones when room count `<= limit` and prioritizing active speakers above the cap.
- **Recording renderer & encoder (`workers/recording`):** Throttle canvas composition to 30 fps, encode WebM segments via native `Uint8Array.prototype.toBase64` / `FileReader` instead of byte-wise JS loops, issue per-tile `setPreferredLayers` feeding SFU `reconcileVideo`, default ffmpeg to `-preset superfast` while preserving ADR 0026 `650k`/`64k` rate bounds and storage quotas, and accept remote TLS control/gateway URLs (`https://`/`wss://`) over a shared storage mount.
- **Control-plane slot decoupling & worker liveness (`apps/flock_control/flock_control/processing/schema.py`, `recording.py`):** Add nullable `jb_recording.captured_at` (additive per ADR 0003). Refresh `jb_recording_worker.seen` on every authenticated worker `heartbeat` so active workers are never pruned after `WORKER_TTL`. Set `captured_at` on `heartbeat` with `captured=True` to free capture slots (`outcome IS NULL AND captured_at IS NULL`) and per-project concurrency while continuing to reserve `2 * allowance` storage across all unfinished jobs (`outcome IS NULL`) and bounding finalizing backlog via `FLOCK_RECORDING_MAX_FINALIZING` (default `4`, `>= 1`). Accept remote `wss://*/signal` gateway URLs matching `runs.py` validation rules.
- **Stopping a recording (`workers/recording`):** The gateway cuts the recorder off as soon as someone stops the capture, and Control tells the recorder when the session closes, but Control marks the capture as ended only after the last transcription audio is stored. In either case the recorder stops recording at once and waits up to 15 seconds for that mark before it calls the recording partial. After a stop, every call from the gateway says how long ago it was (`since_stop_ms`), so the recorded end is the moment of the stop. Neither storing audio nor waiting for Control's processing lock counts as missing video. The gateway keeps renewing its lease until then, so Control does not take slow storage for a dead gateway. A renewal never ends the capture. If the session has closed or the capture limit has passed, Control tells the gateway to stop and does not extend the lease; the gateway stores its last audio and then stops the capture. If it does not, the lease runs out. The missing end is measured from `began_ms`, when Control learned that the renderer was ready, less the time that call took. Startup time then does not count as missing, and a slow call cannot hide missing seconds.

## Consequences

- Recording throughput scales across capture/finalization overlap without violating disk quotas or allowing unbounded finalization queues, active workers stay healthy past `WORKER_TTL`, and remote TLS media workers can operate against the control plane and SFU.
