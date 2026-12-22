# Probe the uplink when a camera starts small

Chrome's estimate of a publisher's uplink often drops in the first second of a call. It then grows only about 8% a second, because Chrome sends no more than the estimate allows and nothing tests for more. Everyone sees that camera at 180p or 360p for 10 to 30 seconds, even when the uplink could carry 720p.

For the first 20 seconds after a camera is published, while Chrome reports `qualityLimitationReason: 'bandwidth'`, the SDK lowers the top encoding's `maxBitrate` by 10% for 300 ms and restores it. Chrome sends its own short probe when this limit rises. Browsers that don't report the reason are left alone.

On a heavily loaded machine, the sender kept 720p from appearing within 3 seconds in 10 of 400 starts without this and in 1 of 400 with it.

We rejected:

- `x-google-start-bitrate`: the estimate drops after the start, so slow starts were as common with it.
- Lowering `maxBitrate` far below the estimate: it worked less often and reduced quality more.
- Forcing more bitrate to a viewer whose downlink estimate is low, with `setMinOutgoingBitrate`: viewers on a 600 kbps link lost 2 to 3 seconds of audio.
- Triggering mediasoup's own probe with `setMaxOutgoingBitrate`: after early packet loss mediasoup holds the estimate down on purpose and limits the probe, so it made no difference.
