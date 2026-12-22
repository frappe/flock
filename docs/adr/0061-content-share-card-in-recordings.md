# Show an app's content share as a card in recordings

An app can share a document in a call without publishing media, so the recorder has nothing to receive. The app's backend tells control the title, the sharer's name and the kind over `/v1/recording/content-share`, and control returns it with the recorder's existing attach and verify checks.

- **Redis, not the database.** The card is only useful while the share is open, so it is kept for 90 seconds and the app repeats it. If Redis is down or loses it, the recording goes on without a card until the next repeat.
- **Updates to one call run one at a time.** Each takes the session's row lock, and the newest sequence is kept for a day. So an older update cannot bring back a card that was removed. The sequence and the card are written together, and if Redis fails the update is refused.
- **Control, not the gateway.** Any gateway can take the request, and a restarted gateway needs no state.
- **No link or credential.** Unknown fields are refused, so a document link cannot reach the recorder by mistake.
- **A screen share wins the main tile.** It carries real content, while the card only says what was shared.
