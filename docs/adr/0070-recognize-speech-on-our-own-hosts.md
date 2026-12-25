# Offer speech recognition on our own hosts

[ADR 0058](0058-hosted-captions-connect-on-speech.md) moved recognition to a hosted gateway, because our own needed a GPU host. Newer models do not. `FLOCK_LOCAL_SPEECH=1` runs NVIDIA Parakeet TDT 0.6B v3 on the processors Flock already has, for captions and transcripts, with nothing billed by the minute. It is off by default, and the hosted gateway stays the normal choice.

`flock-speech` answers the two requests Flock already makes, `/v1/models` and `/v1/audio/transcriptions`, on `127.0.0.1:8090`. The caption and transcription workers do not know the difference. Captions use [phrases](0069-caption-phrases-over-batch.md), because the server has no realtime endpoint.

Measured on one Apple M4 core with the headsets of ES2004a, a recorded four-person meeting. Drafts repeat an unfinished phrase about every 1.5 s, so that text appears while someone is still speaking:

| Meetings captioned at once | 95% of final texts within | 95% with drafts on |
|---|---|---|
| 4 | not measured | 481 ms |
| 6 | 336 ms | 856 ms |
| 10 | 552 ms | not measured |

Word errors, without fillers such as "um":

| Audio | v2, English only | **v3, 25 European languages** |
|---|---|---|
| Caption phrases, three headsets of ES2004a | 12.1% | 11.0% |
| Transcript sources, the same headsets | 12.7% | 13.8% |
| Video calls, two Indian speakers (EdAcc) | 13.2% | 11.0% |
| Video calls, five US speakers (EdAcc) | 19.0% | 16.8% |
| Sentences read aloud in Indian accents (Common Voice) | 9.1% | 9.1% |

- **Other models tried**: none was worth changing to.

| Model | Errors, caption phrases | Core-seconds per second of speech, caption phrases |
| --- | --- | --- |
| Parakeet v3 | 11.1% | 0.09 |
| Parakeet Ultra | 11.3% | 0.09 |
| Parakeet Redux | 14.0% | 0.11 |
| Parakeet 110M, English only | 14.5% | 0.02 |
| Nemotron 3.5 streaming, which knows Hindi | 16.6% | 0.36 |
| Omnilingual 300M, which knows Hindi | 29.0% | 0.19 |
| Shruti Hindi, which knows Hindi and English | 45.9% | 0.03 |

- **Load**: a second of speech takes 0.06 to 0.1 core-seconds, and the process holds about 1.4 GB. Drafts double the work, and `FLOCK_CAPTION_DRAFT_MS=0` turns them off. If a shared vCPU does 40 to 50% of an M4 core's work, one carries the captions of about two or three meetings with drafts, or four or five without. Nobody has measured it on x86.
- **Accuracy**: we have no Pathway result for the same audio, so compare the two by ear before switching.
- **Languages**: v3 detects 25 European languages by itself. It knows no Hindi or any other Indian language, and guesses instead of refusing, so Hindi or mixed speech needs the hosted gateway. [Shruti](https://huggingface.co/udgamlabs/Shruti-ONNX), a 54 MB Apache-2.0 model that sherpa-onnx can already run, comes closest: 19.0% errors on 50 Hindi sentences read aloud, against 19.6% for Qwen and 26.8% for Omnilingual. It wrote much of our English meeting in Hindi, though, and its authors report 26 to 40% errors on Hindi conversation and more on x86 servers. Test it on real Hindi calls before offering it. Until then Qwen, hosted for a cent or two a meeting hour, is the better choice.
- **Silence around a clip**: v3 returned nothing for 12 of about 200 transcript sources, mostly ones that began in the middle of a word, and made 19.0% errors. A quarter of a second of silence on each side brought that to about 13%. v2 did not need it. The EdAcc and Common Voice rows were measured without it.
- **Media comes first**: the server uses one thread at low priority. One clip is recognized at a time. When 64 wait, more are refused, and a caption whose request has timed out is skipped, so an overloaded host drops captions instead of falling behind.
- **Each host has its own**: a Media Node captions its own rooms, and Control transcribes. Audio does not leave the host. A Control installed with Pilot takes the same setting.
- **Model**: the installer downloads 480 MB from the sherpa-onnx releases, only when this is on, and checks its SHA-256. The weights are NVIDIA's under CC BY 4.0.

At OpenAI's list prices, captions cost about $1.46 for each meeting hour in `live` mode and transcripts about $0.30. One extra 2 vCPU host for $40 a month therefore pays for itself after about 27 captioned hours a month.
