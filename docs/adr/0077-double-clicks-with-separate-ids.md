# Make repeated actions safe without a shared ID

Operation IDs (ADR 0039) protect retries. A double-click is two requests with two IDs, so each one used to take effect: two polls, two enforcement notices, two copies of a usage revision, or an error for a click that had already worked.

Deduplicate by intent, in two places:

- **SDK.** A `Call` shares the pending promise when the latest call to the same action on the same target has the same input. It releases the promise on success or failure. A different input in between starts a new request, so on, off, on sends three.
- **Gateway and Control.** An action that asks for a state the room is already in returns the current result without a broadcast, notice or revision. Control still stores an `Operation` for each ID. A repeat records the original in `delivery_operation`, so both IDs report the same enforcement receipt.

Do not deduplicate chat, reactions or appended room data on the server. The same message twice can be deliberate. Chat is only shared in the SDK while the first send is pending. A Grant remains single-use, so a second ID gets `grant_replayed`, and concurrent credential rotations still have one winner.

## Consequences

A host cannot open two identical polls at once; closing the first allows it. Room data repeats are matched on the connection as well as the subject, so a reconnected writer takes over its entry. `delivery_operation` is an additive column and needs `migrate`.
