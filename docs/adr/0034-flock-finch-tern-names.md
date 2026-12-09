# Name the platform Flock, the client SDK Finch and TURN Tern

The service was named Jetbridge. Rename it with at most three brand names, one per thing people talk about separately: **Flock** for the platform, its SFU, the control app (`flock_control`) and server-side packages (`@flock/*`); **Finch** for everything that runs in a client (published as `@frappe/finch` and `@frappe/finch-*`, see [ADR 0048](0048-sdk-npm-names.md)); **Tern** for the TURN deployment. Every other part takes a descriptive name under Flock.

The rename is total, with no aliases: the old names were only used by this repository and its local benches, and Suite consumes the SDK only through the adapter patches kept here.

## Consequences

Environment variables use `FLOCK_*`, HTTP headers `X-Flock-*`, the browser debug handle is `window.finch`, and SDK errors are `FinchError`. Local state under `.dev/` created before the rename (the control site with the `jetbridge_control` app installed, `.dev/jetbridge-sdk` packs, `*.jetbridge.localhost` sites) must be recreated. Historical revisions checked out by tooling such as renewal A/B still use `@jetbridge/*`.
