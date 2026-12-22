# Let apps encrypt media through sender and receiver hooks

Suite Meet needs encrypted rooms on Flock. Flock gets no encryption code: Finch hands the app each `RTCRtpSender` and `RTCRtpReceiver` before media flows, and the app attaches its own transform. The gateway forwards frames it cannot read.

- **Hooks, not an encryption option.** Ciphers, keys and key exchange belong to the app. The same hooks serve any other transform.
- **Before the offer and answer.** The hooks run inside mediasoup-client's `produce()` and `consume()`, so no media leaves before the app has attached its transform. If the send hook throws, publishing fails and nothing is sent.
- **The app exchanges keys outside Flock.** Suite plans to use its own backend, which can check who may change them.
- **The app picks the codec.** `videoCodec: "vp9"` or `"vp8"` is enough. AV1 and H264 gave no video in Chrome when encrypted.
- **Flock does not know a call is encrypted.** The app does not send `e2ee_required`, which control still refuses ([decision 0031](0031-e2ee-deferred.md)). The app must keep captions, transcription and recording off, because Flock cannot tell that their input is unreadable.

Flock still sees names, presence and audio levels.
