# Keep pre-join, processors and scheduling application-owned

Expose preview/device selection, reusable capture and app-supplied MediaStreamTrack processors through core and framework sessions, with explicit ownership, input fallback and gated disposal. Let backends ensure durable Rooms without starting media and configure one project webhook receiver; Control stores lifecycle and presence events transactionally and a separate delivery loop sends signed, per-room ordered, at-least-once notifications. Stable IDs let receivers deduplicate, and room end reports durable retirement or expiry rather than command acceptance or last participant departure.

## Processor ownership and webhook contracts

- **`MediaProcessor` ownership and atomic swap**: The application owns its processing graph, while the SDK owns only the returned track and invokes `dispose()`. Raw capture stays live during `setProcessor()` / `replaceTrack()` swaps so sender tracks can be detached in place, and the previous processing graph is kept alive until sender track replacement commits successfully.
- **HMAC secret rotation**: Configuring a webhook secret returns `{configured, key_id}` and never includes the secret or its hash in Control receipts. Rotating a secret takes effect immediately for all subsequent delivery attempts, including queued retries, so receivers must accept overlapping `key_id`s across rotation.
- **Delivery lease and reconciliation index**: Gateway webhook claim holds a `30 s` delivery lease before another gateway can reclaim an in-flight event. Before claiming events, Control reconciles expired intents by joining `Webhook Subscription` to `Connection Intent`'s project index rather than scanning full history on every delivery tick.
