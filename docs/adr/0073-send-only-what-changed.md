# Send only what changed, and nothing that nobody watches

A four-person call that nobody touched pulled about 31 KB a second of signaling through its browsers. Almost all of it was the same health report, repeated twice a second to every participant. The camera of a person alone in a room was uploaded and thrown away. Control calls repeated state that Control had already stored.

## Browser and gateway

- **Health reports are deltas.** The browser asks for `mediaEvidence` with `{detail: 'health', since}` and gets only the fields that moved since the last report it applied. A sequence the gateway no longer recognises gets a full report. The 500 ms cadence is unchanged, so faults are found as fast as before.
- **Signaling is compressed** with `permessage-deflate`, a 4 KB window kept between messages, and memory level 5. It costs about 135 KB of gateway memory for each connection and about 25 ms of CPU for a broadcast to 1,000 sockets. It used to be off unless `FLOCK_WS_DEFLATE=1`; now it is on unless `FLOCK_WS_DEFLATE=0`. A client whose offer has a smaller window, or that the gateway cannot read, is left uncompressed rather than refused. Compressed requests are unpacked one at a time, so a burst from one client reaches the 64-request limit more slowly. The limit is unchanged, and a client that goes over it is still closed with 4008.
- **Replies that carry a secret are never compressed.** These are join, renew, transport creation, ICE restart, signaling resume and lobby entry. A participant can put chosen text into the same connection, and a shared compression window would let the message size reveal the secret. For the same reason, browsers compress each request on its own, so a grant token never shares a window with later messages, and recorder connections, which carry participants' names beside ICE credentials, are not compressed at all.
- **Codec capabilities are sent once.** The gateway keeps the capabilities a browser reported, so `consume` no longer repeats them. The browser sends a fingerprint of the router capabilities it has stored, and the gateway leaves them out of the reply when it matches. If the connection drops before the gateway has the list, the browser sends it again before it repeats a `consume` that relies on it.
- **A poll vote sends the poll,** not the whole daily activity. Raised hands are broadcast on join only if they changed.
- **Unwatched cameras stop sending.** A browser that joins with `demandPause: 1` can be told that nobody is watching (layer `-1`), and it then turns off every encoding. A muted camera does the same instead of sending black frames. Media repair does not treat either as a fault. Simulcast layers are set through mediasoup-client's `setMaxSpatialLayer`, so its stored SDP answer agrees with them; otherwise the next renegotiation, such as turning on a microphone, starts a hidden camera again. If the browser refuses to pause or restart an encoder, the SDK tries again after 0.25, 1 and 4 seconds, and then every 10 seconds. It never replaces the camera itself: a camera that should be sending and is silent goes to the existing media repair, which has a fixed number of steps. The first viewer to come back waits for the encoder to start: 0.4 to 1.9 seconds in the browser test. A viewer who subscribes while a simulcast camera is still silent would otherwise stay black, because mediasoup picks no layer before it has measured a bitrate and nothing asks it again. The gateway therefore repeats the layer choice 80 ms after the first packet, as it already did for VP9 and AV1, and once more a second later if it is still needed. The same applies when the camera falls silent just after somebody subscribes. A recorder is a viewer too and gets the same recovery: without it, cameras that stopped and returned during a recording took up to 5.4 seconds to come back, and with it up to 2.5. Before this, a hidden camera kept uploading its smallest layer. Microphones keep sending, because the first word would otherwise be lost.

## Gateway and Control

- **Bodies of 1 KB or more are gzipped** in both directions. The gateway compresses only after Control has answered with `Accept-Encoding: gzip`, and only requests that are safe to repeat, so a Control that stops reading gzip costs one ordinary retry and never repeats an admission, a moderation or a recording step. Control applies the existing size limits to the decompressed body.
- **Room reconciliation starts 2.9 seconds after the last one finished**, checked once a second, instead of every second, and not at all on a gateway with no sessions. Signals and commands still arrive through their own path. The one visible effect is that the `participant_left` webhook for a participant whose authority expired can be about three seconds late instead of one.
- **A rejected usage checkpoint is retried alone,** with gaps that double up to 30 seconds. The gateway used to resend the full batch, about 60 KB, twice a second until an operator stepped in. Order and custody are unchanged ([ADR 0011](0011-operator-quarantine-custody.md)): nothing behind the rejected checkpoint moves until Control accepts it. After a quarantine, delivery can take up to 30 seconds to resume. Failures to reach Control still retry every 500 ms.
- **Recording snapshots and transcript names** are sent only when they changed.

## Compatibility

Every change is negotiated or added beside the old form. Old SDKs get full health reports and keep sending their capabilities, and an old Control never receives a gzipped body. Upgrade Control before gateways, as usual.

## Measuring

`scripts/wire-bench.ts` runs real browsers and simulated members against a local gateway and counts the bytes of each phase. It needs `./scripts/control-bench.sh start`. Set `WIRE_REPORT` to write the numbers as JSON.

## Left alone

- **Watched media** keeps its bitrates. It is most of the traffic in a busy call, and cutting it further costs picture quality.
- **Webhook claim polling** stays on the machine that runs Control.
- **A lower health cadence** would save little now and would find faults later.
