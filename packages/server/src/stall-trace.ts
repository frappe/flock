import {createWriteStream} from 'node:fs';
import {monitorEventLoopDelay} from 'node:perf_hooks';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGzip} from 'node:zlib';
import type {types} from 'mediasoup';

type TraceEvent = types.ProducerTraceEventData | types.ConsumerTraceEventData;
type Target = {
  id: string;
  on(event: 'trace', listener: (event: TraceEvent) => void): unknown;
  off(event: 'trace', listener: (event: TraceEvent) => void): unknown;
  enableTraceEvent(types: ['rtp']): Promise<void>;
};

const MAX_PACKETS = 500_000;
const MAX_SAMPLES = 2_000;

export function openStallTrace(env = process.env) {
  const path = env.FLOCK_STALL_TRACE;
  if (!path || (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')) return;

  const packetRows: string[] = [];
  const loadRows: string[] = [];
  let traceErrors = 0;
  let droppedPackets = 0;
  let droppedSamples = 0;
  const now = () => Number(process.hrtime.bigint()) / 1e6;
  const before = now();
  const epoch = Date.now();
  const anchor = ['clock', (before + now()) / 2, epoch].join(',');
  const delay = monitorEventLoopDelay({resolution: 10});
  delay.enable();
  let previous = now();
  const timer = setInterval(() => {
    const at = now();
    if ((loadRows.length || droppedSamples) && at - previous < 1) return;
    if (loadRows.length < MAX_SAMPLES) loadRows.push(['loop', at, at - previous, delay.max / 1e6].join(','));
    else droppedSamples++;
    previous = at;
    delay.reset();
  }, 100);
  timer.unref();

  return {
    async watch(target: Target, workerPid: number) {
      const seen = new Set<string>();
      const onTrace = (trace: TraceEvent) => {
        if (trace.type !== 'rtp') return;
        // SAFETY: Mediasoup rtp trace events populate rtpPacket and isRtx on trace.info.
        const {rtpPacket, isRtx} = trace.info as {
          rtpPacket?: {ssrc: number; timestamp: number; sequenceNumber: number; marker: boolean; payloadSize: bigint};
          isRtx: boolean;
        };
        if (!rtpPacket) {
          if (packetRows.length < MAX_PACKETS) traceErrors++;
          return;
        }
        if (!isRtx) {
          const key = `${trace.direction}:${rtpPacket.ssrc}:${rtpPacket.sequenceNumber}`;
          if (seen.has(key)) return;
          if (seen.size >= 65536) seen.delete(seen.values().next().value!);
          seen.add(key);
        }
        if (packetRows.length >= MAX_PACKETS) {
          droppedPackets++;
          return;
        }
        packetRows.push(['rtp', trace.direction, target.id, workerPid, trace.timestamp, rtpPacket.ssrc,
          rtpPacket.timestamp, rtpPacket.sequenceNumber, Number(rtpPacket.marker), Number(isRtx),
          rtpPacket.payloadSize].join(','));
      };
      target.on('trace', onTrace);
      try {
        await target.enableTraceEvent(['rtp']);
      } catch {
        target.off('trace', onTrace);
        traceErrors++;
      }
    },
    async close() {
      clearInterval(timer);
      delay.disable();
      function* rows() {
        yield anchor + '\n';
        for (const row of packetRows) yield row + '\n';
        for (const row of loadRows) yield row + '\n';
        yield ['end', droppedPackets, droppedSamples, traceErrors].join(',') + '\n';
      }
      await pipeline(Readable.from(rows()), createGzip({level: 1}), createWriteStream(path, {flags: 'wx', mode: 0o600}));
    },
  };
}
