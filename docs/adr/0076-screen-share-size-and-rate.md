# Share screens at up to 1920×1200 and 30 frames a second, and slow down when frames queue

Screen shares were capped at 1920×1080 and aimed for 10 frames a second. A full-screen share from a 16:10 laptop was shrunk to 1728×1080, so small text lost detail, and videos and demos looked jerky.

- **Size**: the cap is now 1920×1200. 16:9 screens still share at 1920×1080.
- **Rate**: a share starts at 30 frames a second. When packets wait more than 50 ms to be sent, or in Firefox when more than 15% of them are resent, the SDK drops it to 10. Once moving pictures fit again, it climbs through 15, 20 and 30. The app has nothing to set.

## Why the rate has to adapt

At 30 frames a second everywhere, video improved but fast scrolling through dense text got worse. The frames compete for the same bitrate, so they queue and each one is blurrier.

We shared a drawn 1920×1200 Chromium 145 tab between two local connections. Scrolling ran for 1.5 s and then stopped:

| Content, AV1 | Rate | Frames shown a second | Typical delay | Final page shown after | Sharpness 3 s after stopping (PSNR) |
|---|---|---|---|---|---|
| Scrolling, no limit | 10 | 6.8 | 0.34 s | 1.0 s | 38.4 dB |
| Scrolling, no limit | 30 | 10.4 | 1.59 s | 2.0 s | 29.6 dB |
| Scrolling, no limit | **automatic** | 7.0 | 0.25 to 0.30 s | 1.0 to 1.5 s | 34.8 to 37.8 dB |
| Scrolling, 1.2 Mbit/s | 10 | 2.2 | 1.75 s | 3.5 s | not caught up |
| Scrolling, 1.2 Mbit/s | 30 | 2.9 | 2.27 s | 5.5 s | not caught up |
| Scrolling, 1.2 Mbit/s | **automatic** | 2.6 | 1.68 s | 3.5 s | not caught up |
| Moving shapes, no limit | 10 | 10 | 0.10 s | | |
| Moving shapes, no limit | **automatic** | 30 | 0.05 s | | |
| Moving shapes, 1.2 Mbit/s | 10 | 10.1 | 0.21 s | | |
| Moving shapes, 1.2 Mbit/s | **automatic** | 10.1 | 0.23 s | | |

Each row is one 30-second run, or two where a range is given. The text is a hard case: ordinary pages have more empty space.

- When a document was followed by moving shapes, the share was back at 30 in about 6 s with AV1 and 9 s with VP9.
- With VP9, viewers got 15 frames a second for moving shapes even at 30. That is still more than 10.
- With VP9, scrolling caught up up to half a second later than at 10.

## How it decides

- **The signal in Chromium** is how long each packet waited before it was sent, from Chromium's `totalPacketSendDelay`. It stayed at 0 to 1 ms for moving shapes at 30, and passed 70 ms within half a second when text scrolled. Bitrate does not separate the two, because both reach the cap.
- **It drops at once and climbs in steps.** Going from 10 straight to 30 kept frames as large as before, and on a slow link the queue reached 1.8 s. If a step does not hold, the SDK goes back one step and waits twice as long before it tries again, up to a minute.
- **Only motion counts towards a climb.** A still page says nothing about whether 30 would fit.
- **The signal in Firefox** is the share of packets it had to resend, because it does not report the wait. Up to 5% counts as clear.
- **Browsers that report neither** share at 10.

## Firefox

Firefox 146 shared a real 1920×1200 screen to Chromium, with the same drawn pages. Ranges cover repeated 24-second runs; other rows are one run each.

| Content, codec, link | Rate | Frames shown a second | Typical delay |
|---|---|---|---|
| Scrolling, VP9, no limit | 10 | 8.6 | 0.14 s |
| Scrolling, VP9, no limit | 30 | 14.8 | 0.17 s |
| Scrolling, VP8, no limit | 10 | 3.9 | 0.48 s |
| Scrolling, VP8, no limit | 30 | 12.0 | 0.21 s |
| Moving shapes, VP9, no limit | 10 | 7.1 | 0.12 s |
| Moving shapes, VP9, no limit | **automatic** | 29.0 | 0.07 s |
| Moving shapes, VP9, 2.5 Mbit/s | 10 | 7.5 | 0.20 s |
| Moving shapes, VP9, 2.5 Mbit/s | **automatic** | 26.4 | 0.12 s |
| Moving shapes, VP9, 1.2 Mbit/s | 10 | 7.0 to 7.4 | 3.0 to 4.5 s |
| Moving shapes, VP9, 1.2 Mbit/s | 30 | 16.1 to 18.3 | 5.2 to 5.7 s |
| Moving shapes, VP9, 1.2 Mbit/s | **automatic** | 7.5 to 7.6 | 1.1 to 3.1 s |
| Moving shapes, VP8, 1.2 Mbit/s | 10 | 6.2 to 6.3 | 5.7 to 6.9 s |
| Moving shapes, VP8, 1.2 Mbit/s | 30 | 12.2 to 12.9 | 7.0 to 9.4 s |
| Moving shapes, VP8, 1.2 Mbit/s | **automatic** | 6.6 | 3.7 to 4.5 s |

- At 30 on a link with room, scrolling did not queue the way it did in Chromium.
- Over a whole run, resent data averaged under 3% at 2.5 Mbit/s and 14% or more at 1.2 for moving shapes at a fixed rate. A short burst at 2.5 still caused one drop to 10, 20 s into a run.
- On the 1.2 Mbit/s link Firefox runs seconds behind at any rate. The slowdown keeps 30 from making that worse; it does not fix it.

## What we rejected

- **2560×1600**: AV1 took about 1.8 times as long to encode as 1920×1200, and viewers got 7.7 frames a second while text scrolled.
- **An option for the app to ask for 30**: the presenter would have to know to choose it before sharing.
- **`contentHint: "motion"` with `degradationPreference: "balanced"`**: Chromium shrank the picture to 576×360 and sent 11 to 17 frames a second. Shares keep `"detail"` and `"maintain-resolution"`.
- **A 6 Mbit/s cap**: it did not clearly reduce the delay or the blur while scrolling at 30.
