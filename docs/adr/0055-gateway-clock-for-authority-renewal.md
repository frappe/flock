# 0055: Gateway clock for authority renewal

The SDK scheduled grant renewal from the gateway's absolute `expires_at` against the browser's wall clock. A participant whose computer clock ran about 40 seconds or more behind scheduled renewal after the grant had already expired, so the gateway closed the connection with `grant_expired` every grant lifetime (5 minutes) and the app rejoined.

## Decision

Join and renew replies carry `server_time`, the gateway's wall clock in milliseconds. The SDK records the offset from its own clock on every join and renew reply and uses gateway-corrected time wherever it compares against `expires_at` (renewal scheduling and the resume retry check). The offset ignores one-way latency; its error is bounded by the request round trip, well inside the renewal margin.

## Compatibility

The field is optional for clients. Older SDKs ignore it and keep today's behaviour; a newer SDK against an older gateway falls back to an offset of zero.
