# 0060: Connection diagnostics in the gateway log

During a live call the presenter's media stopped for about three seconds for everyone. The gateway logged nothing: signaling stayed up, and ICE only reports `disconnected` after its consent timeout. Separately, `signal_closed` covered both a person leaving and the gateway dropping a slow client.

## Decision

- **Media gaps come from metering samples.** Metering already reads every transport's stats each 500 ms, so it passes them to an optional observer instead of adding a second poll. A gap is 1.5 s without incoming RTP on a send transport that has an unpaused microphone or camera and was receiving media. Screen shares alone do not count, because a static screen sends little.
- **Loss is read on demand.** mediasoup transport stats have no packet loss. Stream stats are read only when the best stream's score falls below 7, at most once per 30 s per producer.
- **The gateway records its own closes.** A close code cannot show who started the close: a kicked client echoes the gateway's code, or the socket ends with 1006. The cause is stored before closing.
- **No addresses or free text.** Path changes log only whether the address or protocol changed. Client close reasons are logged only when they match the SDK's own.

Loss on the way to a receiver is not covered; it needs per-consumer reads that grow with room size.
