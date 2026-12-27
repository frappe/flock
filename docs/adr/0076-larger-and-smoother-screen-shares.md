# Share screens at up to 1920×1200, and at 30 frames a second when asked

Screen shares were capped at 1920×1080. Many laptops have 16:10 screens, so a full-screen share was shrunk to 1728×1080 and small text lost detail. Shares also aim for 10 frames a second, which suits documents but makes a video or demo look jerky.

- The cap is now 1920×1200. 16:9 screens still share at 1920×1080.
- `publishScreen({motion: true})` asks the browser for 30 frames a second. `MeetingSession.setSource("screen", true, {motion: true})` does the same. The SDK keeps the choice when it has to publish the share again. The default stays at 10, with at most 20.

Measured in Chromium 145 between two local connections, from a drawn 2560×1600 screen, with a 4 Mbit/s cap:

| Content | Size and rate | AV1 | AV1 encoding, per frame | VP9 | VP9 encoding, per frame |
|---|---|---|---|---|---|
| Scrolling text | 1728×1080, 10 fps | 4,015 kbit/s | 9.3 ms | 4,005 kbit/s | 14.6 ms |
| Scrolling text | **1920×1200, 10 fps** | 804 kbit/s | 4.3 ms | 3,851 kbit/s | 10.3 ms |
| Scrolling text | 2560×1600, 10 fps | 1,030 kbit/s | 7.9 ms | 3,748 kbit/s | 15.1 ms |
| Moving shapes | 1728×1080, 10 fps | 2,981 kbit/s | 5.8 ms | 2,306 kbit/s | 12.7 ms |
| Moving shapes | **1728×1080, 30 fps** | 3,987 kbit/s | 5.4 ms | 3,840 kbit/s | 9.7 ms |

Each row is one six-second run, and we did not measure picture quality. The large AV1 difference while scrolling depends on how the text lines up with the scaled pixels, so don't expect it in general.

In a Flock call, a Chromium 145 tab share of a 2560×1600 page reached a Firefox 146 viewer at 1920×1200, at 10 frames a second by default and 30 with `motion`. It stayed at 30 after the room moved from AV1 to VP9.

We rejected:

- **2560×1600**: AV1 took about 1.8 times as long to encode as 1920×1200, and viewers got 7.7 frames a second while text scrolled.
- **`contentHint: "motion"` with `degradationPreference: "balanced"`** for smoother shares: Chromium shrank the picture to 576×360 and still sent only 11 to 17 frames a second. Shares keep `"detail"` and `"maintain-resolution"`, so on a slow connection they lose frames before sharpness.
- **30 frames a second for every share**: moving pictures improved and typing did not change, but scrolling dense text got worse. See below.

## Why 30 is not the default

We captured a real 1920×1200 Chromium tab that scrolled dense text for 1.5 s and then stopped, and compared what a viewer decoded with the original:

| Link and codec | Rate | Frames shown a second while scrolling | Typical delay | Viewer sees the final page after | Sharpness 3 s after stopping (PSNR) |
|---|---|---|---|---|---|
| No limit, AV1 | 10 fps | 6.8 | 0.3 s | 1.0 s | 38.4 dB |
| No limit, AV1 | 30 fps | 10.4 | 1.6 s | 2.0 s | 29.6 dB |
| 1.2 Mbit/s, AV1 | 10 fps | 2.2 | 1.8 s | 3.5 s | not caught up |
| 1.2 Mbit/s, AV1 | 30 fps | 2.9 | 2.3 s | 5.5 s | not caught up |

Each row is one 30-second run, with about three scrolls. A second AV1 run at 30 without a limit gave nearly the same numbers. VP9 also took longer to catch up at 30. This text is a hard case: ordinary pages have more empty space.

At 30 the frames compete for the same bitrate, so they queue and each one is blurrier. Moving shapes on an unlimited link did reach 26 to 30 frames a second with little added delay. Making 30 the default would need the SDK to lower the rate when frames start to queue.
