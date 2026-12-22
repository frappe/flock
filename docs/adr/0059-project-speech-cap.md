# Cap captions and transcripts per project with one monthly allowance

Captions and transcripts are the only features billed by an outside provider per minute, and one gateway key serves every project on a host ([ADR 0058](0058-hosted-captions-connect-on-speech.md)). Without a cap one project can use up the credit and stop speech for all of them.

- **One allowance**: `monthly_speech_minutes` counts `caption` and `transcription` ledger samples together, because the gateway charges almost the same for both. A project's 0 falls back to `FLOCK_PROJECT_SPEECH_MINUTES`, so a new project is not left uncapped by accident. A project cannot opt out of the host default with 0; give it a high limit instead.
- **Running captions stop**: other limits only refuse new joins, but a long call could otherwise spend without bound. Control cancels the run on `processing-touch`; the gateway's next `processing-start` is refused, participants see `capacity`, and captions return on their own when the month or the limit changes.
- **Transcripts finish**: only starting is refused. Transcription is counted when a source is transcribed, so a project can overshoot by what is already being captured or queued: at most two captures of four hours at once.
- **Cached for captions**: a caption run polls twice a second, so its answer is kept in Redis for 30 s. The control processes must share it: with an answer each, they disagree for up to 30 s and captions flicker on and off. Transcription starts are rare and always read the ledger.
- **Not the bill**: samples sent leave out the idle seconds the gateway charges for captions. `captionUsage` and `transcriptionUsage` logs remain the source for reconciliation.

There is no alert before the cap. `project_budget_alert` covers call minutes only and nothing consumes it yet.
