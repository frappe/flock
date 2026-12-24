# Offer speech recognition on our own hosts

[ADR 0058](0058-hosted-captions-connect-on-speech.md) moved recognition to a hosted gateway, because our own needed a GPU host. Newer models do not. `FLOCK_LOCAL_SPEECH=1` runs NVIDIA Parakeet TDT 0.6B v2 on the processors Flock already has, for captions and transcripts, with nothing billed by the minute. It is off by default, and the hosted gateway stays the normal choice.

`flock-speech` answers the two requests Flock already makes, `/v1/models` and `/v1/audio/transcriptions`, on `127.0.0.1:8090`. The caption and transcription workers do not know the difference. Captions use [phrases](0069-caption-phrases-over-batch.md), because the server has no realtime endpoint.

Measured on one Apple M4 core with the headsets of ES2004a, a recorded four-person meeting:

| Meetings captioned at once | Median answer | 95% within | Refused |
|---|---|---|---|
| 1 | 128 ms | 194 ms | 0 |
| 6 | 139 ms | 359 ms | 0 |
| 10 | 161 ms | 499 ms | 0 |

- **Drafts**: text also appears while someone is still speaking, because Flock recognizes the unfinished phrase about every 1.5 s. That is twice the work. With it one M4 core kept 95% of the answers for four meetings within 400 ms, and for seven within 1.4 s. The table is without drafts; `FLOCK_CAPTION_DRAFT_MS=0` turns them off.
- **Load**: a second of speech takes 0.06 to 0.1 core-seconds, and the process holds about 1.2 GB. If a shared vCPU does 40 to 50% of an M4 core's work, one carries the captions of about two or three meetings with drafts, or four or five without. Nobody has measured it on x86.
- **Accuracy**: 12.1% word errors on caption phrases and 12.7% on transcript sources, over three headsets. We have no Pathway result for the same audio, so compare the two by ear before switching. Indian accents were not tested.
- **English only**: v2 understands nothing else, and guesses instead of refusing. Parakeet v3 covers 25 European languages with the same caption accuracy, but on one headset's transcript sources it made 1.7 times as many errors as v2. Neither knows Hindi or any other Indian language.
- **Media comes first**: the server uses one thread at low priority. One clip is recognized at a time. When 64 wait, more are refused, and a caption whose request has timed out is skipped, so an overloaded host drops captions instead of falling behind.
- **Each host has its own**: a Media Node captions its own rooms, and Control transcribes. Audio does not leave the host. A Control installed with Pilot cannot run it yet and keeps using a hosted gateway.
- **Model**: the installer downloads 480 MB from the sherpa-onnx releases, only when this is on, and checks its SHA-256. The weights are NVIDIA's under CC BY 4.0.

At OpenAI's list prices, captions cost about $1.46 for each meeting hour in `live` mode and transcripts about $0.30. One extra 2 vCPU host for $40 a month therefore pays for itself after about 27 captioned hours a month.
