# Record meetings in H.264 once and copy the video

The recorder encoded every meeting twice: Chromium wrote VP8, then ffmpeg encoded the whole file again as H.264. That took about 2.3 CPU-hours for each recorded hour of a four-person call.

Chromium now writes H.264 at the same 30 frames a second, and `finalize` copies that video into the MP4 and only encodes the audio. A source that is not H.264, or is larger than 720p, still goes through the old encode, so recordings started by an older worker finish and a browser without H.264 keeps working.

- **Frame rate:** 15 frames a second would save about 10 more points of CPU and nearly half the file size, but it looked stuttery next to the old recordings.
- **Bitrate setting:** Chromium's H.264 encoder uses about half the bitrate it is asked for, so we ask for 1.2 Mbps and get about 600 kbps. The picture is better than the two encodes gave (VMAF 82 against 73 for four cameras, 89 against 84 for slides) in a file of about the same size.
- **Storage budget:** the same encoder ignores its target when a picture will not compress. Grainy film and busy games fed to it directly reached 2 to 3 Mbps, against the 714 kbps that Control reserves ([ADR 0026](0026-shared-stage-recording.md)). When a recording gets 64 MiB ahead of that rate, the renderer draws fewer frames until it is back within it. Ordinary meetings never reach this.
- **Seeking:** a keyframe every 5 seconds, because the copy cannot add any.
- **Frame timing:** the MP4 has a variable frame rate, so `finalize` only requires 30 frames a second from files it encoded itself.

## Repaint only what changed

The renderer drew every tile 30 times a second, and Chromium encoded each result, even when nobody had a camera on. It now repaints a tile only when its name, highlight or video frame changes, and the encoder gets no frame when nothing changed. The canvas also leaves the page, because Chromium spent time painting it to a screen nobody sees. Project renderers keep both old behaviours, since we cannot tell what they draw.

- **Late frames:** the browser counts a video frame slightly before it can be drawn, so a slide change could stay hidden until the next one. A tile is painted once more 100 ms after its last change.
- **Still meetings:** the whole picture is repainted every second, so a still recording has about one frame a second and seeking keeps working.
- **Rejected:** `requestVideoFrameCallback` alone paints on time but lost about one frame a second on moving tiles. `willReadFrequently`, muting the audio elements and running Chromium's GPU process in the browser made no measurable difference.

## Ask for the size each tile shows

The renderer chose a camera's size from its tile, not from the picture inside it. In a two-person call the tiles are 620 by 688, so it decoded 720p to draw 616 by 346. It now fits the camera's own shape into the tile and asks for the smallest size that fills it.

| Recording | CPU before | CPU after |
|---|---|---|
| Two cameras | 28.6% of an M4 core | 20.6% |
| A screen share and one camera | 19.6% | 14.3% |

On a real camera clip the encoded recording lost 0.3 dB. Upright phones and 4:3 webcams fill more of the tile and keep the size they need. A camera that sends fewer pixels than its size promises for ten updates, about three seconds, is asked for one size larger from then on.

We rejected VP9 and AV1, which look better at the same size, because Safari and iOS do not play them reliably.

This replaces the default ffmpeg encode in [ADR 0053](0053-media-processing-efficiency-and-decoupling.md).
