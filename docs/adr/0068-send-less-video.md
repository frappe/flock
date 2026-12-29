# Send less video for the same picture

Most of what a Media Node sends is video, and hosts bill for transfer. We measured in Chrome 153, on real camera clips and on drawn documents and slides, comparing the decoded picture with the original.

## Screen shares use AV1 when everyone can decode it

A 1080p share at 10 frames a second:

| Content | VP9 | AV1 | Quality, VP9 to AV1 (PSNR) |
|---|---|---|---|
| Typing in a document | 1,510 kbit/s | 208 kbit/s | 44.2 to 48.5 dB |
| A new slide every 3 s | 827 kbit/s | 395 kbit/s | 35.4 to 40.7 dB |
| Scrolling a document fast | 2,814 kbit/s | 2,266 kbit/s | 30.3 to 45.7 dB |
| Video in a window | 2,296 kbit/s | 2,225 kbit/s | 44.0 to 46.9 dB |

Chrome turns on AV1's tools for repeated shapes, such as letters, when a track is marked as detail. AV1 took no longer to encode, and a scrolling document took 0.4 ms a frame to decode instead of 1.7 ms.

- **When**: `videoCodec: "auto"` picks AV1 for a screen share from Chromium when the room's shared codec list ([ADR 0050](0050-codec-modernization-and-room-negotiation.md)) has it. If someone who cannot decode AV1 joins, the list changes and the share continues as VP9.
- **The change does not show**: closing the AV1 stream before starting VP9 left viewers without a picture for 0.13 to 0.31 s on one machine, and longer on a slow connection. Now the presenter sends both for two seconds, and the gateway announces the new Producer with `replaces`. Finch keeps the old picture until the new stream has decoded a frame, then changes the track and the publication list in one step, so an app never sees zero or two shares. If the old stream ends first, its last picture stays, and the health check leaves it alone. There is no time limit: after five seconds Finch used to change anyway, which blanked the share when the new stream was late. Stopping the share still removes it at once. The gateway ends the old stream after four seconds if the presenter has not, and does not offer it to people who join during the overlap. A recording shows whichever of the two has a picture.
- **If the new stream cannot start**: the old one keeps going, and Finch tries again after 1, 2, 4 and 8 seconds. If the gateway no longer has the old one, Finch closes it and starts a new share.
- **If the receive transport is replaced before a viewer has the new picture**: Chrome paints a video black once its transport closes, so Finch leaves the old transport open in the browser until the change. With VP9 held back for ten seconds, the last picture stayed up the whole time.
- **If the codec changes again before a viewer has the new picture**: the viewer keeps the old one and waits for the newest stream.
- **Attaching the new track**: giving a video element a new stream blanks it for about 0.12 s in Chrome, so `attachTrack` changes the track inside the stream it already has. Firefox ignores that, and there the ordinary change takes about 20 ms. This helps apps that attach the new track to the same element.
- **Older apps and gateways**: both sides say at join whether they know `replaces`. A viewer that does not gets the old behavior, and so does a presenter whose gateway does not.
- **Cameras still change the old way**, because which cameras a viewer receives depends on their Producer ids.
- **Viewers**: Firefox 151 played these shares in Suite, with one blank frame when the codec changed. Safari 27 on an M4 played them too, but was blank for up to 1.4 s at the change. So Finch leaves AV1 out of what Safari says it can receive, and a call with a Safari viewer keeps its shares on VP9.
- **Other browsers stay on VP9**: only Firefox and browsers that name Chromium in `navigator.userAgentData` send or receive AV1 as described here. Ladybird puts `Chrome/` in its user agent but has no `userAgentData`, and we have not tested it. Firefox receives AV1 but does not send it.
- **One layer**: AV1 shares are sent as `L1T1`, while VP9 shares keep `L1T3`. mediasoup 3.32.1 can start forwarding a higher AV1 temporal layer at any frame, where for VP9 it waits for a switching point. A viewer could then get frames that depend on one it never received, and the picture stood still for about a second until the next key frame. So a viewer on a slow connection can't get an AV1 share at a lower frame rate, and gets all of it: on a 1 Mbit/s link a viewer heard about 61% of the audio during an AV1 video share, against 83% to 100% with VP9. We tried `L1T1` for VP9 as well. It stopped the freezes described below, but that viewer then heard 53% to 57%, so VP9 keeps its layers.
- **A change to VP9 can still freeze**: an AV1 document uses so little that a viewer's bandwidth estimate can fall far below the real link when VP9 starts (8,068 to 91 kbit/s in one change). mediasoup sends nothing of a layered stream whose lowest layer does not fit, so the share stood still for up to 7.5 s in tests on one machine. Holding 5 Mbit/s for the viewer while the share starts removed the freeze in 6 of 6 changes, but a viewer on 1 Mbit/s then heard 74% to 85% of the audio instead of 90% to 97%. Not fixed.
- **Not for transformed media**: with `onRtpSender` set the share stays on VP9, because encrypted AV1 gave no video in Chrome ([ADR 0062](0062-app-owned-media-encryption.md)).
- **Not for cameras**: at the same bitrate AV1 looked only 0.2 dB better than VP9 and took twice as long to encode.
- **Not with screen simulcast, and not from Firefox or Safari**: we did not measure those.

The person who cannot decode the old share asks for it once before the presenter has switched. The gateway now answers `policy_paused`, which Finch waits out, instead of `scope_mismatch`, which it reports to the app as an error.

## VP9 cameras are capped at 1.5 Mbit/s

The cap covers all three sizes. The small ones take the same share at either cap, so the whole cut falls on 720p, which only large tiles receive:

| Cap | 720p layer | Quality, two clips (PSNR) |
|---|---|---|
| 1.8 Mbit/s | 1,230 kbit/s | 40.3 and 39.4 dB |
| **1.5 Mbit/s** | **935 kbit/s** | **39.7 and 38.6 dB** |
| 1.2 Mbit/s | 643 kbit/s | 38.6 and 37.6 dB |

1.5 Mbit/s sends 24% less to a large tile for 0.6 to 0.8 dB, which is hard to see at this quality. 1.2 Mbit/s would send 48% less, but the loss starts to show, so that is a choice for the product. VP8 and H.264 cameras keep 1.8 Mbit/s, since they need more for the same picture.

When no one needs 720p, a VP9 camera stops sending it, and its cap drops from 500 to 400 kbit/s for the two sizes left. The 360p layer goes from about 356 to 256 kbit/s, 28% less. Enlarged to 720p and compared with the original, the picture lost 0.35 dB. While someone watches 720p, the 360p layer stays at about 418 kbit/s, because the browser divides the larger cap itself.

## Thumbnails from VP9 cameras run at half frame rate

VP8 cameras already send their smallest size at 15 frames a second. VP9 sent it at 30, and the top half of those frames took 30% of its bitrate. When a receiver asks for the smallest size, the gateway now leaves those frames out: 141 kbit/s became 98 kbit/s in Chrome, and going back to a larger size brings them all back. This happens in the gateway, so apps that choose layers themselves save too. A webcam that slows to 15 frames a second in poor light shows 7 or 8 in a thumbnail.
