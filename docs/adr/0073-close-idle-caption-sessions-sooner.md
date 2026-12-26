# Close idle caption sessions sooner

[ADR 0058](0058-hosted-captions-connect-on-speech.md) kept a caption session open for 10 s after a speaker's last final, because connecting took about a second. Pathway bills those seconds like speech.

We replayed the word timings of 171 recorded meetings of about four people (the AMI corpus) against the rules for opening and closing sessions, with one second to connect:

| Idle time | Billed minutes per meeting hour | Billed for each second of speech | Turns that need a new session |
|---|---|---|---|
| 10 s | 136 | 1.94 | 24% |
| 5 s | 113 | 1.62 | 40% |
| 3 s | 100 | 1.43 | 51% |
| 2 s | 92 | 1.32 | 60% |
| 1 s | 83 | 1.18 | 72% |
| **Length of the last turn, up to 3 s** | **86** | **1.23** | **65%** |

- **As long as the last turn, up to three seconds**: a short reply such as "yeah" rarely has a second one behind it, so a session now stays open after a turn for as long as that turn lasted, at most `FLOCK_STT_IDLE_MS`, which defaults to 3000. That came to 86 billed minutes, 37% fewer than the 10 s rule. A fixed 1.5 s costs the same but makes slightly more long turns wait, 59% against 57%.
- **Spare connection**: while a caption worker has a speaker, `WarmSocket` keeps one TCP and TLS connection to the gateway open and unused, and the next session starts on it. This is not a session, so it is not billed. It saves the two round trips a new connection needs before the WebSocket request, half of the four spent before audio can be sent. It is replaced every 30 s, and a session that finds it dead opens an ordinary connection within the same five-second limit. When two people start at once, the second connects as before.
- **What a viewer sees**: a turn after a pause may show its first words later than it did, by the time to open a session. No words are lost, since audio waits for the session.

We rejected closing a session early only when someone else speaks: with the same wait it saves no more than a shorter idle time, because in a conversation someone else nearly always does. We also rejected sending the session settings and audio before the gateway has answered. It would save another round trip, but a gateway that is still connecting to its model could drop them.

The table is a simulation. Compare `captionUsage` in the caption workers' logs with the metered caption samples to see the real ratio.
