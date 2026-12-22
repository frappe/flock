# Diagnosing egress drops on a single-queue SFU

Inspect the interface carrying the media traffic. Compare counter deltas across the same interval as the call. A root shaper and its child can count the same drop.

```sh
dev=eth0
ethtool -l "$dev"
ethtool -g "$dev"
tc -s -d qdisc show dev "$dev"
ip -s link show dev "$dev"
nstat -az UdpSndbufErrors UdpRcvbufErrors
```

If the child is fq_codel, inspect both total drops and drop_overlimit. CoDel can drop packets in response to persistent queue delay before the packet limit is reached. A token bucket overlimit indicates that traffic had to wait for tokens. It does not count lost packets. Increasing UDP socket buffers alone does not change the qdisc limit.

## Optional 1 Gbit/s lab profile

This recipe is for a drained, dedicated Linux test host with one TX queue and the kernel default fq_codel root. Verify the current configuration and keep out-of-band access. Do not replace a custom hierarchy, a multiqueue root or provider-managed shaping. The commands affect every flow on the interface. Use a privileged network administration session.

```sh
set -eu
dev=eth0
tc qdisc show dev "$dev" | grep -q '^qdisc fq_codel 0: root '
tc qdisc add dev "$dev" root handle 1: tbf rate 1gbit burst 262144 latency 50ms overhead 24
if ! tc qdisc add dev "$dev" parent 1:1 handle 20: fq limit 16384 flow_limit 2048
then
  tc qdisc del dev "$dev" root handle 1:
  exit 1
fi
tc -s qdisc show dev "$dev"
```

The 256 KiB burst limits token accumulation. The fair queue replaces the token bucket's default FIFO. The child packet limit now controls buffering, so the parent latency argument provides no 50 ms guarantee. The 16,384 packet budget covers brief bursts above 10,240 packets seen with 15 rooms of 100 participants on a single virtio queue. At 500 bytes per packet a full queue holds about 66 ms at line rate, potentially much longer if the NIC stalls. Fair queueing removes CoDel's early drops. Persistent oversubscription can increase latency or cause tail drops.

Repeat a full hold with direct UDP and actual Meet clients. Check qdisc and socket errors, RTT tails, receiver gaps, decoded speech, frame rates, admission and grant renewals. A zero drop counter alone cannot establish acceptable call quality. If the queue stays full, reduce offered load or add egress capacity.

After draining, verify that the root is still the trial shaper and restore the kernel default.

```sh
tc qdisc show dev "$dev" | grep -q '^qdisc tbf 1: root ' && tc qdisc del dev "$dev" root handle 1:
tc qdisc show dev "$dev"
```
