# SFU UDP buffers

The shared WebRtcServer requests 8 MiB receive and send buffers by default.
`RTC_RECV_BUFFER_SIZE` and `RTC_SEND_BUFFER_SIZE` accept integer bytes from
16 KiB through 1 GiB. Invalid values fail startup before a Worker is allocated.

Deployment owners provision `net.core.rmem_max` and `net.core.wmem_max` at least
8388608, preserving any higher existing value. This repository never changes
sysctls. Recreate the listener during a planned drain/restart after provisioning;
changing a ceiling does not resize an existing socket. The gateway checks every WebRtcServer UDP socket at startup and when replacing a
Worker. It identifies the socket by port and Worker PID. Linux doubles the
socket's buffer accounting, so the gateway divides each reported grant by two
before comparing it with the request. For example, a reported 8 MiB from an
8 MiB request means the effective grant is 4 MiB.

- `RTC_UDP_BUFFER_POLICY=warn` logs a short or unavailable grant and continues
  startup. `require` refuses startup and closes any listeners already allocated.
- `/health.workers[].udp` reports requested sizes, Linux-reported
  `receive` and `send`, request-comparable `effectiveReceive` and
  `effectiveSend`, and the observed `grant` status. It also reports socket
  `drops`, the observation time and the startup check under `startup`.
  `/health.udp` represents the first Worker. Full on-demand
  `mediaEvidence` (when `detail` is not `'health'`) includes the same
  socket observations. Missing observations remain null.
- Recurring observations never spawn a process per poll. A socket's buffer
  grant cannot change after creation, so the gateway reads it once with
  `ss -uanme` (batched across ports that appear in the same poll), keyed by
  port and socket inode, and reuses it. Each poll reads live `drops` for those
  inodes from `/proc/net/udp` and `/proc/net/udp6` asynchronously. A socket
  whose inode disappears is re-read; a port `ss` cannot describe is retried
  after 30 s. Spawning `ss` on the gateway event loop stalled it for
  100-300 ms per `/health` refresh under the reliability soak.

`node scripts/udp-buffer-burst.mjs` compares two isolated owned gateways on
HTTP 7898 / UDP 50105. Each receives 10000 datagrams of 1200 bytes while its own
native worker is paused. It always resumes and closes that worker. It records
socket drops, host Udp RcvbufErrors deltas, burst time and CPU tick observations
in `.dev/batch-b-udp-burst.json`. CPU is expected to be zero while paused; this
is queue absorption evidence, not a CPU/load/call-capacity benchmark. Random
UDP payloads are rejected by the SFU after resume. Host counters are shared and
may include unrelated traffic; per-owned-socket drops are the primary evidence.

This shared devbox's ceiling is not changed. Above-request ceiling qualification,
production RTP burst latency and capacity remain deployment qualification work.
