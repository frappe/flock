# Resume SDK operations idempotently and bound transport repair

A dropped signaling socket rejected in-flight SDK creates, so a brief gateway restart lost the operation or left orphans. `produce`, `consume`, `createTransport` and the closes now carry a client `opId`; the gateway caches replies, and resume replays deferred creates with their original `opId` before inventory reconciliation, so a retried create returns its cached resource instead of a duplicate. Closes settle immediately and reconciliation finishes any server-side cleanup.

`produce` retries `metering_unavailable` with jittered exponential backoff (250 ms base, 3500 ms deadline) while the transport is current, then fails. Transport repair spends a per-slot token bucket (3 per 10 min) with a 30 s exponential cooldown, refunded on failed allocation and cleared by 30 s of healthy eligible delivery, so a flapping slot cannot churn forever yet a later blip can still recover. If `consume` fails with `OperationError` (such as a browser demux conflict) after receiving an offer from the gateway, `mediasoup-client`'s internal `RemoteSdp` state is already ahead of the `RTCPeerConnection` and would poison every subsequent `consume()` on that transport; `Call` immediately replaces the broken receive transport slot (when replacement budget permits) rather than exhausting the producer. `MediaHealth` counts video ingress above 2 packets per 500 ms as eligible, so 10 fps cameras still reach stall and keyframe recovery while static or paused video stays unknown.

We rejected unbounded produce retry, which hides a permanently down spool, and one-shot repair per generation, which cannot recover a second failure in a long call.

## Consequences

Recovery depends on the gateway caching `opId` replies for the resume window. Repair budget is per call and per slot, so reconnecting starts fresh, and a slot that keeps failing after three replacements waits out the 10 min window.
