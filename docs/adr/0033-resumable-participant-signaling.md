# Resume signaling on the active Participant Connection

A participant can reattach signaling to the same gateway activation for 75 seconds after socket loss. Negotiate support at join, use a random in-memory capability scoped to the activation, and replay ordered events from a bounded buffer. Fence and drain the previous socket before reattaching, including when an intermediary leaves that socket apparently open. Expiry, moderation, worker fencing, explicit leave (`Call.leave()` sends WebSocket close code `4008` even before join completes so an in-flight committed attachment is abandoned immediately instead of held for resume), slow-consumer disconnects (`4008` when buffered signaling exceeds `256 KiB` or `65` pending handlers), and replacement continue to stop media independently of signaling. A reconnect never extends authority. A lost activation or exhausted replay window requires a fresh grant and normal admission.

## Consequences

Keep existing WebRTC transports and roster presence during signaling recovery. Do not replay client requests whose outcome is uncertain. Start grant and TURN refresh earlier and retry renewal on the current activation while authority remains valid. Keep stock TURN allocation cancellation at each credential's immutable expiry. Legacy clients and gateways continue to use the existing reconnect path.
