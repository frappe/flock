# Caption by the phrase, through the batch API

A realtime session is billed for every second it is open, at about four times the price of the same audio sent to a batch endpoint (OpenAI lists $0.017 against $0.0045 a minute; Pathway's own prices are not published). `FLOCK_CAPTION_MODE=phrases` sends each phrase to `/audio/transcriptions` when it ends and uses `STT_BATCH_MODEL`. It is the default; `FLOCK_CAPTION_MODE=live` goes back to realtime sessions. On Pathway, `phrases` made fewer word errors than `live` in the test below, but with drafts it sends almost three times the audio, so it only costs less where the batch model is much cheaper per minute.

The real speech gate over the four headsets of one recorded meeting, ES2004a, 17 minutes long:

| Mode | Billed seconds | Cost at OpenAI's list prices |
|---|---|---|
| `live`, with [ADR 0078](0078-close-idle-caption-sessions-sooner.md) | 1,428 | $0.40 |
| `phrases` | 932 | $0.07 |

- **What a viewer sees without drafts**: a phrase appears complete, about 0.6 s plus the request after the speaker pauses, instead of growing word by word. Half the phrases were under two seconds. Someone who does not pause is cut every twelve seconds, at the quietest moment of the last four.
- **Drafts**: `FLOCK_CAPTION_DRAFT_MS` sends the unfinished phrase again after each such stretch of speech and shows the answer until the final text replaces it, much as `live` does. It is 1500 by default, because captions that wait up to twelve seconds during a long turn are not live enough; 0 turns it off. A hosted gateway bills every draft: every 1.5 s makes 2.3 times the audio, so the `phrases` costs on this page, which leave drafts out, grow by that much. One draft is outstanding at a time for a speaker, drafts space out when answers slow down and as a phrase grows past 4.5 s, and metering leaves them out.
- **What a longer cut would gain**: one speech model, Parakeet v2, made 12.6% word errors with a cut at 6 s, 11.8% at 10 s and 11.3% with none, on three of the headsets.
- **Muting**: a speaker's caption stream now stays open while they are muted, in both modes. It used to close at once, which dropped whatever they had just said, and opening it again missed the first words after unmuting. No audio is received during a mute, and nothing is billed: `phrases` sends nothing, and `live` closes its session after a pause as usual. Muted speakers only use places that speakers leave free under `FLOCK_CAPTION_MAX_SPEAKERS`, the latest muted first, and one place always stays free.
- **Silence**: the gate waits for 0.6 s of silence before it ends a phrase, and only 0.28 s of that is sent.
- **Order**: phrases are sent as soon as they end, up to eight at once for a speaker, and shown in the order they were spoken.
- **Failures**: a busy gateway is asked once more after half a second. After that the speaker's captions pause and report their status, as in `live`.
- **Metering**: counts the samples sent, in steps of one second, because the gateway refuses larger ones. Without drafts it matches the bill, which `live` cannot.
- **Hints**: participant names and the title are not sent, as with transcripts.

The table and the 2.3 were measured with the earlier six-second cut.

## Calls that mix Hindi and English

Pathway's batch model gives different answers to the same audio, and sometimes turns Hinglish into broken English. Setting the language to `hi` or `en` did not stop it. Two changes did most of the work: `FLOCK_CAPTION_PROMPT`, one example sentence sent as the request's `prompt`, and cutting at twelve seconds instead of six.

55 clips, nine minutes, played in real time through the caption code to `morph/transcribe` on Pathway's staging service. Word errors, counting a word as right in either script:

| | English | Hindi | Hinglish, airline | Hinglish, bank | Audio sent, with drafts |
|---|---|---|---|---|---|
| `phrases` before, 6 s and no prompt | 6.3% | 30.8% | 20.2% | 26.8% | 1,197 s |
| `phrases` now, 12 s and the default prompt | 5.4% | 6.0% | 12.2% | 12.3% | 1,437 s |
| `live` | 9.2% | 7.5% | 13.4% | 19.1% | 509 s |

English and Hindi are sentences read aloud from FLEURS. The Hinglish clips are many people speaking the same two scripts, so they say little about vocabulary. Answers vary between runs: Hindi before the change ranged from 11% to 31%. A second run of `phrases` now, with nothing set but the gateway, gave 5.4%, 9.6%, 8.6% and 10.8%, and sent 1,395 s.

- **The sentence matters**: one short sentence mixing both languages worked, with two different sentences. A longer one that began in English was copied into captions in 10 of 110 clip runs.
- **Repeated sentences**: the model can still return the example instead of what was said, which happened once in about 500 clip runs. An answer with four words in a row from the example is dropped if it is a draft, and otherwise asked for again without the prompt.
- **Default**: the sentence tested here is sent to `morph/transcribe` when `STT_LANGUAGE` is not set. Another model or a set language gets no example unless `FLOCK_CAPTION_PROMPT` has one, and `none` turns it off. Meetings in languages other than Hindi and English were not tested with it.
- **Waiting for a pause after six seconds**, up to ten, was no better than cutting at six.

`phrases` also works with a speech server that has no realtime endpoint, such as a self-hosted model.

A gateway that charges a minimum for each request would take most of the saving away, since the median phrase is short. Compare a day's bill before switching for good.

## Which batch model

Any gateway with OpenAI's `/models` and `/audio/transcriptions` works, so the model is a price choice. List prices in December 2026, for the captions of one meeting hour like ES2004a, which has 53 minutes of billed speech:

| Model | Price a minute | Captions of a meeting hour | Errors, English phrases | Errors, Hindi read aloud |
|---|---|---|---|---|
| OpenAI, `live` mode | $0.017 | $1.39 | not measured | not measured |
| OpenAI, `phrases` | $0.0045 | $0.24 | not measured | not measured |
| Whisper large-v3-turbo on DeepInfra | $0.0002 | $0.01 | 16.0% | 28.9% |
| Qwen3-ASR 0.6B on DeepInfra | $0.0002 | $0.01 | 14.6% | 19.6% |

- **What was measured**: 8-bit copies of the two open models on a laptop, with 50 Hindi sentences from FLEURS. The hosted ones should be the same or slightly better, but nobody has sent them Flock's audio yet, or heard the difference from Pathway's model.
- **Set the language**: `STT_LANGUAGE=en` for meetings in English, `hi` for Hindi. Left to detect it, Qwen answered 74 of 369 English phrases in Chinese, mostly "嗯" for "mm". Told the language, it still did for 16. Whisper, told the language, never did, which makes it the better choice for English despite its errors; Qwen is better for Hindi. Transcripts now send the language as well, which they did not before, and both send it as `en` because batch endpoints take two letters. We have no good setting for meetings that mix Hindi and English.
- **What was checked at DeepInfra**: its public model list has both, under the names Flock would ask for, and the transcription address answers a request in Flock's form with a request for a key.
- **Drafts become affordable**: 2.3 times the audio is about two cents a meeting hour at $0.0002 a minute, so captions can grow as people speak again.
- **Minimum charges decide it**: Groq lists Whisper turbo at $0.04 an hour but bills at least ten seconds a request, several times the length of the usual phrase. DeepInfra lists a price for each second and we found no minimum, so check the first day's bill.
- **Where the audio goes**: to one more company. If all speech must keep going through Pathway, ask whether it can route to one of these models.
