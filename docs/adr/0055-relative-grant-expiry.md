# 0055: Relative grant expiry for authority renewal

The SDK scheduled grant renewal by comparing the gateway's absolute `expires_at` (epoch seconds) with the browser's `Date.now()`. A participant whose computer clock ran about 40 seconds or more behind scheduled renewal after the grant had already expired, so the gateway closed the connection with `grant_expired` every grant lifetime (5 minutes) and the app rejoined.

## Decision

Join and renew replies carry `expires_in`, the seconds left on the grant when the gateway sends the reply, in place of `expires_at`. On each reply the SDK turns it into a deadline on `performance.now()` and uses that deadline for renewal scheduling and the resume retry check. Renewal never reads the wall clock, so neither a skewed clock nor a clock changed mid-call moves it. The deadline is late by the reply's one-way latency, well inside the 30 second renewal margin.

Sending the gateway's wall clock instead was rejected: it keeps a stored offset tied to `Date.now()` that goes stale when the clock is changed, and puts millisecond and second timestamps side by side in the same reply.

The SDK and gateway are pre-release, so the reply field changes without a compatibility path; an SDK and gateway must be upgraded together.
