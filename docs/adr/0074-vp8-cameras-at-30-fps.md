# Send VP8 and H.264 cameras at 30 frames a second

A camera sent as VP8 or H.264 uses three separate streams. Only the 180p one asked for 15 frames a second, and the other two set no limit. Chromium applied the 15 to all three, so 360p and 720p ran at half rate too. A room falls back to VP8 when one person or a recorder cannot decode VP9 ([ADR 0050](0050-codec-modernization-and-room-negotiation.md)), so one older browser could halve everyone's frame rate.

360p and 720p now ask for 30 themselves. 180p stays at 15.

Measured with VP8 in Chromium, sending a 720p clip that resembles a webcam between two local connections:

| | Before | After |
|---|---|---|
| 720p frame rate | 13 | 29 |
| 720p bitrate | 1,670 kbit/s | 1,730 kbit/s |
| 360p frame rate | 13 | 30 |
| 360p bitrate | 475 kbit/s | 490 kbit/s |
| Encoding time for each second of 360p and 720p | 359 ms | 574 ms |

- **Bandwidth barely changes**, because both streams were already close to their bitrate caps. The same data covers twice the frames, so each frame gets about half the bits. We did not measure picture quality, or how this behaves on a slow uplink.
- **The sender spends about 60% more time encoding 360p and 720p.** That is not total CPU, which we did not measure. We add no fallback of our own for slow devices, and we did not test one.
- **It applies beyond Chromium.** Firefox sends VP8, and Safari sends H.264 or, where a room needs it, VP8. Both get the same limits in every room. We did not test either, or phones.
- **30 everywhere** was rejected because it spends that work on thumbnails, where 15 is enough.
- **30 only at 720p** was rejected because the 360p tiles in a gallery would stay choppy.

The `video-demand` browser test now also runs a call with VP8, and fails if a pinned 720p camera stays at 24 frames a second or below.
