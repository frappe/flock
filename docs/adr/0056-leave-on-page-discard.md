# 0056: Leave on page discard

A browser that closes or reloads a joined tab closes the signaling socket with 1001 and never sends `leave`. With signaling continuity on, the gateway treats any close other than 4003/4008 as a recoverable drop and keeps the participant in the room for the 75 second grace, so other participants see a stale tile until `signal_timeout`. A reloaded page cannot resume the old connection, because its resume key lived in the discarded page.

## Decision

While joined, the SDK listens for `pagehide`. When the page is being discarded (`persisted === false`) it closes the socket with 4008 `leave`, the same final code `leave()` uses, and the gateway removes the participant at once. A page entering the back/forward cache (`persisted === true`) keeps the socket recoverable.

Treating every 1001 as final on the gateway was rejected: browsers also send 1001 for back/forward cache entry and suspended mobile tabs, which can resume, and that would remove the participant from calls they come back to.

## Navigating in Firefox

When a joined tab navigates, Firefox closes the socket with 1001 before `pagehide`, so the 4008 close comes too late. It does the same when a link starts a download and the page stays, so that 1001 is not final either.

On `beforeunload`, in Firefox only, the SDK sends `leaving`, which still arrives before the close. A 1001 within 5 seconds of it gets a 5 second grace instead of 75. A page that stays normally resumes in under a second, which clears the mark; if it cannot resume in time it rejoins as a new connection and loses a running screen share. On a slow navigation the old page resumes too, and its `pagehide` then closes with 4008 in time.

Any other close keeps the full grace. A gateway that does not know `leaving` answers with an error the SDK ignores.
