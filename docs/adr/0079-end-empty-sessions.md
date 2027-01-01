# End empty sessions without an app request

An `active` session used to end only when an application asked: through `/v1/sessions/end`, moderation, or `retire_idle` on `get`. An application that shows who is in a call got `room_ended` late or never. Control now ends a session itself once it has been empty for 75 seconds.

- **Empty means no live Execution Assignment and no unexpired unspent Grant.** The gateway retires its assignments when the last participant leaves, and a lease that runs out covers a crash. This is the same stop proof that `end` uses. An unspent Grant is someone on their way in, including someone waiting in the lobby. Spent Grants do not count: waiting for them to expire would add up to five minutes after everyone has left.
- **The grace starts when Control first sees the session empty**, and is stored in `Session.idle_since`. It is not worked out from when the last participant left, because after an outage of the gateway that moment can be long past, and a call would end before anyone could reconnect. Ensuring the session, issuing a Grant and starting an Execution Assignment clear the mark. Nothing else can make an empty session active again. Connections a crashed gateway left behind are closed when the grace starts, not when it ends, so an application that counts its own grace from `participant_left` (Suite does) finishes before the session ends.
- **75 seconds.** Suite Meet keeps an empty call for 60 seconds and hands out Grants for the same session during that time without asking Flock for its state. A shorter grace would refuse a person who comes back in the last seconds. A dropped participant is already held for 75 seconds by the gateway ([0033](0033-resumable-participant-signaling.md)) before the session counts as empty.
- **It runs in webhook housekeeping**, in the `webhook-claim` transaction, so Room locks keep one ascending order ([0042](0042-control-lock-hierarchy.md)) and `room_ended` can be delivered in the same pass. Self-hosted Control runs no Frappe scheduler, so a scheduled job would not work there. Projects without a webhook are swept too.
- **It applies to every Project, with no option.** We found no consumer that needs an empty session to stay open. Suite retires abandoned calls itself, the examples ensure a session just before each Grant, and `/v1/rooms/ensure` prepares a Room without a session.

`retire_idle` keeps its rule of 60 seconds after the newest Grant expires, so its callers see no change.

## Consequences

An application cannot ensure a session long before it issues the first Grant. It gets `session_ended` and must ensure again.

A Room whose session rows contradict each other is skipped, so that it cannot stop webhook delivery for everyone.

After the upgrade every abandoned session gets its 75 seconds and then ends. Each step handles about 20 sessions per second. Control sends `room_ended` for those whose Project has a webhook. The migration must run before new workers start. It adds indexes on `tabSession` and `tabGrant`, and the second takes time on a large table.
