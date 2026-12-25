# Fill transcripts from captions that were already paid for

With captions and a transcript both on, Flock paid for the same speech twice: once for the captions, and again when the batch job sent each stored source. In `phrases` mode ([ADR 0069](0069-caption-phrases-over-batch.md)) both requests go to the same batch model, so the second one buys nothing.

The gateway now matches finished phrases to the audio it stores for the transcript. When captions heard all of a source, it sends Control the text with `transcription-captioned`, and the batch job skips that source as if it were already transcribed.

Three headsets of ES2004a, played in real time through the caption worker and the capture together, with Parakeet v3 answering:

| | Batch job alone | Filled from captions |
|---|---|---|
| Speech sent again, captions on throughout | 1,001 s | 15 s |
| Speech sent again, two of the speakers muting for 40 s in every 80, ten minutes | 191 s | 14 s |
| Word errors, captions on throughout | 11.4% | 9.8% |

The transcript improves because a phrase ends where the speaker pauses, while a source is cut every ten seconds, often inside a word.

The recording had no silence suppression, which browsers use.

Muting used to spoil this: captions closed five seconds later, and the source after unmuting began before they were ready again. Later phrases then crossed from an unfilled source into the next one, so 130 of the 191 seconds were sent again. Captions now stay open through a mute ([ADR 0069](0069-caption-phrases-over-batch.md)).

- **Anything uncertain goes to the batch job**: a source is only filled if the speaker's captions were ready before it began and stayed ready until every phrase in it was answered. Captions opened halfway, a failed phrase, a full queue or a restarted worker leave the source for the batch job, which works as before. So does a late or lost `transcription-captioned`.
- **Nothing from before the capture**: a phrase that began before the host started the transcript never fills a source.
- **Quiet after a sentence**: a source that holds only the end of a phrase from the one before is filled with nothing, because captions heard no more speech in it. Leaving it to the batch job repeated those words.
- **Boundaries**: a phrase belongs to the source it began in, so a sentence may be listed a few seconds before some of its words. When the next source goes to the batch job instead, its first words can appear twice.
- **Waiting**: a source is settled when the next phrase ends after it, or when the speaker pauses within 0.4 s of its end. Otherwise it waits 30 seconds, longer than any request may take. Sources still waiting when the capture stops, or when the speaker's captions close, go to the batch job.
- **Metering**: a filled source counts as live speech and not as transcription, which is what the provider bills.
- **`live` mode is unchanged**: a realtime session does not report when its words were spoken.
