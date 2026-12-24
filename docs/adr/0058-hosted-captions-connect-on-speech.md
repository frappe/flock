# Send live captions to a hosted model and connect only while someone speaks

Flock no longer runs its own speech recognition. `packages/live-speech` sends captions to an OpenAI-compatible gateway (`STT_URL`, `STT_API_KEY_FILE`), by default Pathway with `morph/transcribe-live`. Pathway bills the wall-clock seconds a realtime session stays connected, so a connection per Producer held through silence costs up to `FLOCK_CAPTION_MAX_SPEAKERS` times the call length.

- **Connect on speech**: `CaptionConnection` opens a session when `SpeechGate` first forwards audio, holds up to 10 s of audio while it connects, and closes it once idle (at most `FLOCK_STT_IDLE_MS`, 3 s since [ADR 0066](0066-close-idle-caption-sessions-sooner.md)). Connecting took about 1 s on 22 December 2026 and buffered audio was transcribed faster than real time, so opening words arrive late rather than being lost.
- **Finals before closing**: every commit receives a `completed` event, including noise and silence, so a session is idle once no commit is outstanding. A commit without a final within 30 s fails the session.
- **Ready means the gateway serves the model**: an open session proves it; otherwise `CaptionHealth` polls `/models` once per worker process while captions are on and requires the configured model in the list. One failed check is tolerated.
- **Failure drops audio**: a refused or lost session discards what was waiting for it, reports its status and backs off. A refused session, for example without credit, keeps that status until a later one opens, because `/models` can pass while realtime is refused. A session that expires after a minute or more reopens on the next speech without a status change.
- **Key rotation**: the key file is read for every request, so replacing it needs no restart.
- **Reconciliation**: metering still counts samples sent, which stays the basis for splitting cost between projects. When a run ends the worker logs `captionUsage` with its connections and connected seconds, each rounded up as Pathway does, for comparison with the bill.

We rejected sharing sessions between speakers in a room, as Suite's own media server does. It saves the idle tail but makes speaker attribution and name hints depend on handover between speakers, and the difference is a few cents per call hour. We kept the 60 s utterance limit because a 45 s utterance returned intact.
