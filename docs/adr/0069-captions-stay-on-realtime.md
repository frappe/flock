# Captions stay on the realtime session

We tried captioning by the phrase: each phrase went to `/audio/transcriptions` when the speaker paused, or after twelve seconds. We removed it before release.

| | Text appears | Audio sent | Word errors, Hinglish |
|---|---|---|---|
| Realtime session | first words after 1.5 to 3 s | once | 13.4% and 19.1% |
| By the phrase | 8 to 12.5 s for a long sentence | about once | 8.6% to 12.3% |
| By the phrase, showing unfinished text every 2 s | first words after about 2 s | almost three times | same as above |

The delays are from five long sentences and the errors from two sets of clips, all played through Pathway in December 2026.

- **Too slow without unfinished text**: nothing is shown until a sentence is over.
- **Too expensive with it**: Morph bills the audio sent, at $0.18 an hour for its batch model and $0.198 for its live one, so sending each phrase several times cost about 2.5 times as much.
- **What we gave up**: better Hinglish, and filling transcripts from captions so that speech in a call with both is sent once. A realtime session does not report when its words were spoken, so filling transcripts from it needs separate work.

One short example sentence mixing Hindi and English, sent as the batch model's `prompt`, more than halved its errors on such speech. After-call transcripts use that model and do not send one yet.
