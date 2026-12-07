# Native receive rig

Build from the repository root with `./scripts/build-scale-receivers.sh`.
Go 1.25.3 (Linux amd64 archive SHA-256 checked on installation), Pion 4.1.6,
and all direct/transitive modules are pinned in go.mod/go.sum. Toolchain, module
cache, build cache and executable stay under `.dev/scale-batch-2/`.

Go/Pion was chosen over Rust/webrtc-rs because its WebRTC transport,
RTP depacketizers and sample builder provide the required receive path in one
stack. This choice is an implementation decision, not a measured language speed
comparison. One process owns all receivers, with a distinct UDP socket for each independent
ICE/DTLS/SRTP association. A shared client socket cannot distinguish several DTLS
associations toward the same mediasoup server tuple; the two-receiver smoke
rejects that earlier mux design. Each participant uses one receive transport
and one PeerConnection with one recvonly transceiver per subscribed publication.

The CLI is the external seam:

```
.dev/scale-batch-2/receivers -url http://127.0.0.1:7898 -room ROOM -n 100 -burst 20 -hold 10s
```

The isolated test host provides `/grant` and proxies `/signal`; credentials stay on the host. Only configured local or remote fixture addresses may use it. The source fixture sends synthetic audio and a moving 720p30 three-layer VP8 camera. Sources renew authority through fresh grants every 120 seconds.

Each receiver uses the actual protocol-1 join/createTransport/connectTransport/
consume/resume exchange. SDP adapts mediasoup's ORTC parameters to Pion. ICE is
UDP-only and the remote media path has no SSH forwarding. The implementation is
currently scoped to Opus/VP8, IPv4 and this test profile. It is not an SDK replacement.

The native client records per-path ICE/DTLS state as well as media; a joined
participant is not evidence of connected or healthy media. The held interval must
advance packets/frames; startup-only media cannot pass.

JSON output reports mint/join/ready timings, signaling-method durations, first RTP
from mint start, packet/byte/payload/timestamp progression, sequence discontinuities,
SSRC, RTP progression by VP8 temporal layer, complete VP8 samples, keyframes and
frame counts/fps per delivered resolution. Hold frame/packet deltas start
after the last receiver joins. VP8 sample assembly checks depacketization rather
than decoding pixels; it cannot attest visual quality. Sequence discontinuities
include reordering and are not equivalent to permanent loss. There is no exact
sender sequence correlation, forced spatial-layer selection control, audio decode/energy
proof or full browser congestion-controller qualification. The final profile
negotiates video transport-cc at the pinned router extension ID 5, counts received
transport sequence headers and independently counts emitted TransportLayerCC
reports at the RTCP writer. Audio has no outgoing extension in this router profile.
Feedback counts are per PeerConnection and repeated on path records; deduplicate
by receiver. Emission does not prove arrival at the SFU. A successful exit proves the encoded
progress checks only; the caller must evaluate reported hold fps/dimensions and
loss against the workload. It must not treat exit zero as a capacity qualification.

Batch 6's receiver declares explicit empty initial demand with its admission,
then replaces revision 2 with the selected source inventory. This requires the
initial-demand join extension (acknowledged by `receiverDemandRevision`); it
avoids briefly requesting the default full-resolution sources while joining.
`-camera-layer 0 -pin-extra` requests up to `visible-limit` quarter-resolution cameras plus
one additional full-resolution camera and both offered screens (`visible-limit`
defaults to 16). The CLI still
observes encoded frames, not decoded pixels. It now follows speaker-selection
events with real SDP renegotiation on the same authenticated receive transport,
records selected/evicted path expectation, and renews fresh authority every
120 seconds. Browser spot observations remain necessary. Omitted initial demand preserves existing client defaults.

The batch-6 frame assembler keeps the pinned upstream sequence/window algorithm
with sparse storage for the active window and pending samples. The 64-track
constructor test measures metadata independently of media payloads. Audio paths
do not allocate a video assembler. The receive window is 512 RTP packets to
accommodate detailed-screen keyframes. Optional frame capture starts at a fresh
keyframe and stops recording a predictive chain after a depacketizer drop until
the next keyframe; replay fixtures require independent pixel decoding first.
`-subject-prefix` gives independently supervised receiver processes distinct
subjects instead of replacing one another's attachment.
