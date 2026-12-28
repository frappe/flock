# Make repeated actions safe without a shared ID

Operation IDs (ADR 0039) protect retries. A double-click is two requests with two IDs, so each one used to take effect: two polls, two broadcasts, or an error for a click that had already worked.

- **SDK.** A `Call` shares the pending promise when the latest call to the same action on the same target has the same input. It releases the promise on success or failure. A different input in between starts a new request, so on, off, on sends three.
- **Gateway and Control.** Polls, votes, pins, hands, captions, capture, channel setup, state writes, lobby decisions, approvals and roles return the current result when nothing would change.

Leave the rest alone. Repeated chat, reactions and appended room data can be deliberate. Removing, banning or ending twice is harmless, so a second ID sends a second notice. A WebSocket does not deliver a message twice, so the gateway keeps no per-socket reply cache. A Grant remains single-use, so a second ID gets `grant_replayed`.

## Consequences

A host cannot open two identical polls at once; closing the first allows it. State writes are matched on the connection as well as the subject, so a reconnected writer takes over its entry.
