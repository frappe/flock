# The browser SDK is MIT; the server stays AGPL

> [ADR 0080](0080-one-call-object-for-apps.md) makes the server SDKs (`@frappe/flock-server` and the Python `flock-sdk`) MIT too.

The browser SDK packages (`@frappe/finch`, `@frappe/finch-react`, `@frappe/finch-vue`) and the `examples/` apps are MIT. Everything else, including `@flock/server`, `@flock/processing-protocol`, `@flock/live-speech`, the control app and the workers, stays AGPL-3.0-or-later. Apps bundle the SDK into their own code, and an AGPL SDK would stop closed-source apps from using a self-hosted Flock. Apps reach the server only over the network, through the SDK in the browser and the control API from their backend, so they never include AGPL code. The SDK packages must not import from the AGPL packages; their only runtime dependency outside the SDK is `mediasoup-client` (ISC).
