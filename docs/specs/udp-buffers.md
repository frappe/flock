# SFU UDP buffers

The shared WebRtcServer requests 8 MiB receive and send buffers by default.
`RTC_RECV_BUFFER_SIZE` and `RTC_SEND_BUFFER_SIZE` accept integer bytes from
16 KiB through 1 GiB. Invalid values fail startup before a Worker is allocated.

`deploy/install.sh` provisions `/etc/sysctl.d/99-flock.conf` with
`net.core.rmem_max` and `net.core.wmem_max` at least 16777216 (or the
configured `RTC_RECV_BUFFER_SIZE`/`RTC_SEND_BUFFER_SIZE` if higher), preserving
any higher existing host value. Local dev scripts never modify host sysctls.
Recreate the listener during a planned drain/restart after changing ceilings;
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
  socket observations. Polls reuse the startup grant (sizes never change) and
  read live drops by inode from `/proc/net/udp{,6}`, never spawning `ss`.
  Missing observations remain null.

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
