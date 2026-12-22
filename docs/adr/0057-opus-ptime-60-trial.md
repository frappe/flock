# 0057. Trial 60 ms Opus packets for high fan-out rooms

Status — experimental, limited to the capacity branch.

With three continuous microphones forwarded to 1,455 listeners, moving from 25 to 16.67 packets per second per track saves about 36,375 outgoing packets per second before retransmits. The single transmit queue on the Helsinki test host dropped packets during admission despite available bandwidth. Admission pacing also changed for this trial, so the load test cannot isolate the effect of packetization.

Keep 40 ms by default. Opt into 60 ms on the gateway and cap the SDK request at the gateway preference. Verify actual traffic per browser because a browser can ignore the request, as discussed in ADR 0052.

mediasoup needs ten audio level samples per window. At 60 ms, 460 ms yields seven or eight. A paced RTP test produced no reports in 2.88 seconds. A 700 ms window normally sees eleven or twelve, with two observers staggered by 350 ms. Silence suppression and loss can still delay detection.

Compared with ADR 0052, packetization adds up to 20 ms of delay and each lost packet covers 20 ms more audio. Only the 60 ms gateway extends the observer window, including for clients using shorter packets. Before changing shipping defaults, measure interactive latency, speech quality under loss, speaker switching and browser compatibility.
