# Offer captions by the phrase, through the batch API

A realtime session is billed for every second it is open, at about four times the price of the same audio sent to a batch endpoint (OpenAI lists $0.017 against $0.0045 a minute; Pathway's own prices are not published). `FLOCK_CAPTION_MODE=phrases` sends each phrase to `/audio/transcriptions` when it ends and uses `STT_BATCH_MODEL`. The default stays `live`.

The real speech gate over the four headsets of one recorded meeting, ES2004a, 17 minutes long:

| Mode | Billed seconds | Cost at OpenAI's list prices |
|---|---|---|
| `live`, with [ADR 0066](0066-close-idle-caption-sessions-sooner.md) | 1,428 | $0.40 |
| `phrases` | 932 | $0.07 |

- **What a viewer sees**: a phrase appears complete, about 0.6 s plus the request after the speaker pauses, instead of growing word by word. Half the phrases were under two seconds. Someone who does not pause is cut every six seconds, at the quietest moment of the last two.
- **Drafts**: `FLOCK_CAPTION_DRAFT_MS` sends the unfinished phrase again after each such stretch of speech and shows the answer until the final text replaces it, much as `live` does. It is off by default, because a hosted gateway bills every draft: every 1.5 s makes 2.3 times the audio. One draft is outstanding at a time for a speaker, drafts space out when answers slow down, and metering leaves them out.
- **What a longer cut would gain**: one speech model, Parakeet v2, made 12.6% word errors with a cut at 6 s, 11.8% at 10 s and 11.3% with none, on three of the headsets.
- **Muting**: a speaker's caption stream now stays open for five seconds after they mute. It used to close at once, which dropped whatever they had just said: the final text in `live`, a whole phrase in `phrases`. No audio is received after the mute.
- **Silence**: the gate waits for 0.6 s of silence before it ends a phrase, and only 0.28 s of that is sent.
- **Order**: phrases are sent as soon as they end, up to eight at once for a speaker, and shown in the order they were spoken.
- **Failures**: a busy gateway is asked once more after half a second. After that the speaker's captions pause and report their status, as in `live`.
- **Metering**: counts the samples sent, in steps of one second, because the gateway refuses larger ones. Without drafts it matches the bill, which `live` cannot.
- **Hints**: participant names and the title are not sent, as with transcripts.

`phrases` also works with a speech server that has no realtime endpoint, such as a self-hosted model.

A gateway that charges a minimum for each request would take most of the saving away, since the median phrase is short. Compare a day's bill before switching for good.
