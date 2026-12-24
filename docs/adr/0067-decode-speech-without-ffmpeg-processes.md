# Decode captions in the worker, and store transcript audio as it was sent

A Media Node ran one ffmpeg for each captioned speaker, and one Node process plus one ffmpeg for each transcribed microphone. Measured on arm64 with eight microphones, a transcript cost 58 MiB and 1.3% of a core for each one, and a caption decoder 23 MiB. Forty transcribed microphones need more than 2 GB, which is most of what a small server has.

- **Captions**: `AudioTap` decodes Opus in the caption worker with the `opus-decoder` package, libopus compiled to WebAssembly. A speaker costs 0.4 MiB, and a third of the CPU. The decoder runs in its own memory, so a malformed packet cannot reach the worker's. Packets are checked against the framing rules of RFC 6716 first, and invalid ones are skipped.
- **Transcripts**: browsers already send Opus and Control already stores it, so the gateway puts the received packets into an Ogg file instead of decoding and encoding them again. This needs no process, no ffmpeg on a Media Node, and loses no quality. If Control has no ffmpeg, the gateway decodes each source to PCM itself.
- **Time**: Chrome sends almost nothing while a microphone is silent. The old decoder left those silences out, so everything said after one was dated too early: by 25 s after 40 s of a quiet speaker. Sources now follow the RTP timestamps. A silence of up to two seconds is kept as silent packets, and a longer one starts a new source.
- **Silence**: silent packets never start a source, so a quiet participant is not stored, sent to Control or read by the transcription worker.
- **Unreadable audio**: Control checks that a source decodes to its stated length. One that does not becomes a gap instead of ending the capture, because its bytes now come from a participant.
- **Pauses**: the transcription worker shortens pauses inside a source to one second before upload. Over 171 AMI meetings this removes about 15% of the billed time. On the audio of one of them, ES2004a, it removed 22%, and a local Whisper `small.en` made half as many word errors (26% instead of 53%), because it invented words in the long pauses.
- **Sounds that are not speech**: loudness alone keeps keyboards, breathing and other people heard through a headset. The transcription worker now also asks the Silero model that captions use, and sends only what is within half a second of speech. It starts one Node process per job, which uses up to 190 MB while the job runs and about 1% of the audio's duration in CPU time. If that process fails or takes over 20 s for a source, loudness decides alone for the rest of the job.

| Kept around | Billed seconds, four microphones | Billed seconds, three microphones | Word errors, three microphones |
|---|---|---|---|
| Sound | 1,813 | 1,577 | 25.1% |
| Speech, probability 0.15 or more | not measured | 1,088 | 24.5% |
| Speech, probability 0.3 or more (chosen) | 1,145 | 1,028 | 20.5% |

These are headset microphones from one AMI meeting, ES2004a, read by Whisper `small.en`. At 0.3 the audio still held 96.2% of the time in which the wearer's words were spoken, against 98.3% before, so a few quiet words can be lost. Errors fell because the recognizer no longer sees other people's faint voices. Headsets in one room are a harder case than separate homes, so expect a smaller saving where people are quiet between turns.

A source now has the bitrate the browser chose, normally 32 kbit/s, as before. An app that publishes high-bitrate audio uses up its transcription storage sooner.

We rejected one shared decoding process for all transcripts, which still decodes and encodes for nothing.

We tried two ways to send less transcript audio, on two or three of the headset microphones from ES2004a with Whisper `small.en`, and kept neither:

| What the worker sent | Billed seconds | Word errors |
|---|---|---|
| Half a second kept around speech (two microphones) | 968 | 18.5% |
| The same, played 1.2 times faster | 807 | 22.9% |
| The same, played 1.4 times faster | 692 | 23.4% |
| Half a second kept around speech (three microphones) | 1,577 | 25.1% |
| 0.3 s kept instead | 1,362 | 31.3% |
