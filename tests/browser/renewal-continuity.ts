import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';

type Interval = {since: number; at: number};
type Packet = {at: number; ssrc: number; timestamp: number; sequence: number; marker: boolean};
type Trace = {packets: Map<string, Packet[]>};
type Classification = 'ingress' | 'egress-only' | 'downstream' | 'unavailable';
type BrowserGap = Interval & {previousRtp?: number; nextRtp?: number; progressDelta?: number};

export type LayerChange = {at: number; spatial: number | null};
export type EncodingSample = {
  at: number;
  sampledAt?: number;
  encodings: {
    layer: number; ssrc: number; packets: number;
    framesEncoded?: number; framesSent?: number; captureFrames?: number; sourceId?: number;
  }[];
};

export function observeSenderEncodings({screen}: {screen: boolean}) {
  const w = window as any;
  const samples: Record<string, EncodingSample[]> = {};
  let stopped = false;
  let timer: number;
  const sources = new Map<string, number>();
  const read = async (source: 'camera' | 'screen') => {
    const producer = w.finch.publications.get(source) as
      {id: string; rtpSender?: RTCRtpSender} | undefined;
    const sender = producer?.rtpSender;
    if (!producer || !sender) return;
    const parameters = sender.getParameters().encodings;
    const at = Date.now();
    const track = sender.track;
    const stats = await sender.getStats();
    const screenSources = source === 'screen' ? [...stats.values()].filter(row => row.type === 'media-source') : [];
    const pc = source === 'screen' && (w.peers as RTCPeerConnection[]).find(pc => pc.getSenders().includes(sender));
    const sharedSources = pc && !screenSources.length ? [...(await pc.getStats()).values()] : [];
    const sampledAt = Date.now();
    const encodings: EncodingSample['encodings'] = [];
    for (const row of stats.values()) {
      if (row.type !== 'outbound-rtp' || /rtx$/i.test(stats.get(row.codecId)?.mimeType ?? '')) continue;
      const layer = source === 'screen' && parameters.length === 1 ? 0 :
        parameters.findIndex(({rid}) => rid !== undefined && rid === row.rid);
      if (layer < 0 || !Number.isFinite(row.ssrc) || !Number.isFinite(row.packetsSent)) continue;
      const encoding: EncodingSample['encodings'][number] = {layer, ssrc: row.ssrc, packets: row.packetsSent};
      if (source === 'screen') {
        const input = stats.get(row.mediaSourceId) ??
          screenSources.find(input => input.trackIdentifier === track?.id) ??
          sharedSources.find(input => input.type === 'media-source' &&
            (input.id === row.mediaSourceId || input.trackIdentifier === track?.id));
        encoding.framesEncoded = row.framesEncoded;
        encoding.framesSent = row.framesSent;
        if (input?.type === 'media-source' && track && sender.track === track &&
            (!input.trackIdentifier || input.trackIdentifier === track.id)) {
          const identity = JSON.stringify([input.id, track?.id]);
          if (!sources.has(identity)) sources.set(identity, sources.size);
          encoding.sourceId = sources.get(identity);
          encoding.captureFrames = input.frames;
        }
      }
      encodings.push(encoding);
    }
    if (encodings.length) (samples[producer.id] ??= []).push({at, sampledAt, encodings});
  };
  const poll = async () => {
    await Promise.allSettled(screen ? [read('camera'), read('screen')] : [read('camera')]);
    if (!stopped) timer = window.setTimeout(poll, 80);
  };
  w.finishSenderEncodings = () => {
    stopped = true;
    clearTimeout(timer);
    return samples;
  };
  void poll();
}

export type IceRestart = {started: number; completed?: number; pc: number};

export function observeRenewalIce() {
  const w = window as any;
  const restarts: IceRestart[] = [];
  w.renewalIce = restarts;
  const fragment = (description: RTCSessionDescription | null) =>
    description?.sdp.match(/^a=ice-ufrag:(\S+)/m)?.[1];
  const connected = (pc: RTCPeerConnection) =>
    pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
  const native = RTCPeerConnection.prototype.setConfiguration;

  RTCPeerConnection.prototype.setConfiguration = function (config) {
    native.call(this, config);
    const pc = this;
    const previous = fragment(pc.currentRemoteDescription);
    if (!previous) return;
    const restart: IceRestart = {started: Date.now(), pc: w.peers.indexOf(pc)};
    restarts.push(restart);
    const check = async () => {
      if (pc.signalingState === 'closed' || Date.now() - restart.started > 7000) return;
      const remote = fragment(pc.currentRemoteDescription);
      if (remote && remote !== previous && pc.signalingState === 'stable' && connected(pc)) {
        const local = fragment(pc.currentLocalDescription);
        try {
          const stats = await pc.getStats();
          const rows = [...stats.values()];
          const transport = rows.find(row => row.type === 'transport' && row.selectedCandidatePairId);
          const pair = transport ? stats.get(transport.selectedCandidatePairId) :
            rows.find(row => row.type === 'candidate-pair' && row.selected) ??
            rows.find(row => row.type === 'candidate-pair' && row.nominated && row.state === 'succeeded');
          const candidate = pair && stats.get(pair.localCandidateId);
          if (pair?.state === 'succeeded' && candidate && connected(pc) &&
              fragment(pc.currentRemoteDescription) === remote &&
              (!candidate.usernameFragment || candidate.usernameFragment === local)) {
            restart.completed = Date.now();
            return;
          }
        } catch {
        }
      }
      window.setTimeout(check, 25);
    };
    void check();
  };
}

export type PathSample = {
  at: number; sampledAt: number; pc: number; revision: number; pair?: number;
  candidateType?: string; relayProtocol?: string;
};
export type ScreenPath = {samples: PathSample[]; restarts: IceRestart[]};

export function observeScreenIce() {
  const w = window as any;
  const paths: Record<string, PathSample[]> = {};
  const pairs = new Map<string, number>();
  const revisions = new Map<RTCPeerConnection, number>();
  let stopped = false;
  let timer: number;
  const read = async (key: string, pc: RTCPeerConnection | undefined, peers: RTCPeerConnection[]) => {
    if (!pc) return;
    if (!revisions.has(pc)) {
      revisions.set(pc, 0);
      const change = () => revisions.set(pc, revisions.get(pc)! + 1);
      pc.addEventListener('iceconnectionstatechange', change);
      pc.addEventListener('signalingstatechange', change);
    }
    const stable = () => pc.signalingState === 'stable' &&
      (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed');
    const revision = revisions.get(pc)!;
    const at = Date.now();
    const sample: PathSample = {at, sampledAt: at, pc: peers.indexOf(pc), revision};
    try {
      if (!stable()) return;
      const stats = await pc.getStats();
      if (!stable() || revision !== revisions.get(pc)) return;
      const rows = [...stats.values()];
      const transports = rows.filter(row => row.type === 'transport' && row.selectedCandidatePairId);
      const selected = rows.filter(row => row.type === 'candidate-pair' && row.selected);
      const pair = transports.length === 1 ? stats.get(transports[0].selectedCandidatePairId) :
        transports.length === 0 && selected.length === 1 ? selected[0] : undefined;
      const local = pair && stats.get(pair.localCandidateId);
      if (pair?.state === 'succeeded' && local && stats.has(pair.remoteCandidateId)) {
        const identity = JSON.stringify([sample.pc, pair.id, pair.localCandidateId, pair.remoteCandidateId]);
        if (!pairs.has(identity)) pairs.set(identity, pairs.size);
        sample.pair = pairs.get(identity);
        sample.candidateType = local.candidateType;
        sample.relayProtocol = local.relayProtocol;
      }
    } finally {
      sample.sampledAt = Date.now();
      (paths[key] ??= []).push(sample);
    }
  };
  const poll = async () => {
    const peers = w.peers as RTCPeerConnection[];
    const call = w.finch;
    const screen = call.publications.get('screen');
    const pending: Promise<void>[] = [];
    if (screen?.rtpSender) {
      pending.push(read('send:' + screen.id,
        peers.find(pc => pc.getSenders().includes(screen.rtpSender)), peers));
    }
    for (const publication of call.getPublications()) {
      if (publication.source !== 'screen') continue;
      const video = document.getElementById(publication.id) as HTMLVideoElement | null;
      const track = (video?.srcObject as MediaStream | null)?.getVideoTracks()[0];
      if (track) pending.push(read('recv:' + publication.id,
        peers.find(pc => pc.getReceivers().some(receiver => receiver.track === track)), peers));
    }
    await Promise.allSettled(pending);
    if (!stopped) timer = window.setTimeout(poll, 80);
  };
  w.finishScreenIce = () => {
    stopped = true;
    clearTimeout(timer);
    return {paths, restarts: w.renewalIce as IceRestart[]};
  };
  void poll();
}

export function readStallTrace(path: string): Trace {
  const rows = gunzipSync(readFileSync(path)).toString().trim().split('\n');
  const [clock, mono, epoch] = rows[0].split(',');
  if (clock !== 'clock' || !Number.isFinite(Number(mono)) || !Number.isFinite(Number(epoch)) ||
      rows.at(-1) !== 'end,0,0,0') throw new Error('Incomplete native packet trace');
  const offset = Number(epoch) - Number(mono);
  const packets = new Map<string, Packet[]>();
  for (const row of rows) {
    const [type, , id, , at, ssrc, timestamp, sequence, marker, rtx, payload] = row.split(',');
    if (type !== 'rtp' || rtx !== '0' || Number(payload) <= 0) continue;
    const packet = {at: Number(at) + offset, ssrc: Number(ssrc), timestamp: Number(timestamp), sequence: Number(sequence), marker: marker === '1'};
    const prior = packets.get(id);
    if (prior) prior.push(packet);
    else packets.set(id, [packet]);
  }
  for (const stream of packets.values()) stream.sort((a, b) => a.at - b.at);
  return {packets};
}

const overlap = (a: Interval, b: Interval) => Math.min(a.at, b.at) - Math.max(a.since, b.since);
export const inRenewal = (gap: Interval, windows: Interval[]) => windows.some(window => overlap(gap, window) >= 0);
const elapsed = (gap: Interval) => gap.at - gap.since;

function packetGaps(packets: Packet[], interval: Interval, markersOnly: boolean) {
  const gaps: Interval[] = [];
  let since = interval.since;
  for (const packet of packets) {
    if (packet.at <= since || (markersOnly && !packet.marker)) continue;
    if (packet.at >= interval.at) break;
    gaps.push({since, at: packet.at});
    since = packet.at;
  }
  gaps.push({since, at: interval.at});
  return gaps;
}

function largestOverlap(gaps: Interval[], interval: Interval) {
  return gaps.reduce((largest, candidate) => Math.max(largest, overlap(candidate, interval)), 0);
}

const maxSampleSpacingMs = 125;

function stablePath(path: ScreenPath | undefined, interval: Interval) {
  if (!path) return false;
  const {samples, restarts} = path;
  const first = samples.findLastIndex(sample => sample.sampledAt <= interval.since);
  const last = samples.findIndex(sample => sample.at >= interval.at);
  if (first < 0 || last <= first) return false;
  const baseline = samples[first];
  if (baseline.pair === undefined || interval.since - baseline.at > maxSampleSpacingMs ||
      samples[last].sampledAt - interval.at > maxSampleSpacingMs) return false;
  return samples.slice(first, last + 1).every((sample, i) =>
    sample.pc === baseline.pc && sample.pair === baseline.pair && sample.revision === baseline.revision &&
    sample.sampledAt - samples[first + Math.max(0, i - 1)].at <= maxSampleSpacingMs) &&
    !restarts.some(restart => restart.pc === baseline.pc &&
      overlap({since: restart.started, at: restart.completed ?? Infinity}, interval) >= 0);
}

function matchedMarkers(packets: Packet[], gap: BrowserGap) {
  const markers = (timestamp: number | undefined) => {
    const matches = new Map<string, Packet>();
    for (const packet of packets) {
      if (!packet.marker || packet.timestamp !== timestamp) continue;
      const key = JSON.stringify([packet.ssrc, packet.sequence]);
      if (!matches.has(key)) matches.set(key, packet);
    }
    if (matches.size === 1) return matches.values().next().value;
  };
  const from = markers(gap.previousRtp);
  const to = markers(gap.nextRtp);
  if (!from || !to || from.ssrc !== to.ssrc || to.at <= from.at) return;

  const span = (to.sequence - from.sequence) & 0xffff;
  const sequences = new Set<number>();
  let interveningFrame = false;
  for (const packet of packets.slice(packets.indexOf(from) + 1, packets.indexOf(to) + 1)) {
    if (packet.ssrc !== from.ssrc) continue;
    const offset = (packet.sequence - from.sequence) & 0xffff;
    if (offset === 0 && packet.timestamp === from.timestamp) continue;
    if (packet.timestamp !== to.timestamp || offset === 0 || offset > span) interveningFrame = true;
    else sequences.add(offset);
  }
  return {from, to, consecutive: !interveningFrame && span > 0 && sequences.size === span};
}

function encoderCountersFlat(samples: EncodingSample[], interval: Interval, ssrc: number) {
  const flat = samples.filter(sample => sample.at >= interval.since &&
    (sample.sampledAt ?? Infinity) < interval.at);
  if (flat.length < 2 || flat[0].sampledAt! - interval.since > maxSampleSpacingMs ||
      interval.at - flat.at(-1)!.at > maxSampleSpacingMs) return false;
  const rows = flat.map(sample => sample.encodings.length === 1 &&
    sample.encodings[0].ssrc === ssrc ? sample.encodings[0] : undefined);
  const first = rows[0];
  if (!first || ![first.sourceId, first.captureFrames, first.framesEncoded, first.framesSent, first.packets]
    .every(Number.isFinite)) return false;
  if (!rows.every((row, i) => row && row.sourceId === first.sourceId && Number.isFinite(row.captureFrames) &&
      row.captureFrames! >= rows[Math.max(0, i - 1)]!.captureFrames! &&
      row.framesEncoded === first.framesEncoded && row.framesSent === first.framesSent && row.packets === first.packets &&
      flat[i].sampledAt! - flat[Math.max(0, i - 1)].at <= maxSampleSpacingMs) ||
      rows.at(-1)!.captureFrames! <= first.captureFrames!) return false;

  return true;
}

function matchScreenGap(gap: BrowserGap, ingress: Packet[], egress: Packet[]) {
  const rawMs = elapsed(gap);
  if (rawMs <= 300 || gap.progressDelta !== 1 || gap.previousRtp === undefined || gap.nextRtp === undefined) return;
  const output = matchedMarkers(egress, gap);
  if (!output || output.from.at > gap.since || output.to.at > gap.at) return;
  const input = matchedMarkers(ingress, gap);
  if (!input || input.from.at > output.from.at || input.to.at > output.to.at) return;
  const inputMs = input.to.at - input.from.at;
  const outputMs = output.to.at - output.from.at;
  const frameJitterMs = 50;
  const rtpMs = ((input.to.timestamp - input.from.timestamp) >>> 0) / 90;
  const nativeAccountsForGap = input.consecutive && output.consecutive &&
    Math.abs(inputMs - rtpMs) <= frameJitterMs && Math.abs(rawMs - inputMs) <= frameJitterMs &&
    Math.abs(rawMs - outputMs) <= frameJitterMs && Math.abs(inputMs - outputMs) <= frameJitterMs;
  return {inputMs, outputMs, additionalMs: Math.max(0, rawMs - inputMs), nativeAccountsForGap,
    senderSsrc: input.from.ssrc, consumerSsrc: output.from.ssrc,
    input: {since: input.from.at, at: input.to.at}, output: {since: output.from.at, at: output.to.at}};
}

export function observeTrack(trace: Trace | undefined, producerId: string, consumerId: string | undefined,
  kind: 'audio' | 'video', lifetime: Interval, samples: EncodingSample[] = [], layers: LayerChange[] = []) {
  const ingress = trace?.packets.get(producerId);
  const egress = consumerId && trace?.packets.get(consumerId);
  if (!ingress?.length || !egress || !egress.length) {
    return {available: false, classification: (_gap: Interval): Classification => 'unavailable', layerStop: (_gap: BrowserGap) => undefined, screenGap: (_gap: BrowserGap, _sendPath?: ScreenPath, _receivePath?: ScreenPath) => undefined, nativeGaps: []};
  }

  const inbound = packetGaps(ingress, lifetime, false);
  const outbound = packetGaps(egress, lifetime, false);
  const markerGaps = kind === 'video' && egress.some(packet => packet.marker)
    ? packetGaps(egress, lifetime, true) : outbound;
  const classify = (gap: Interval): Classification => {
    if (largestOverlap(inbound, gap) >= elapsed(gap) * 0.6) return 'ingress';
    return Math.max(largestOverlap(outbound, gap), largestOverlap(markerGaps, gap)) >= elapsed(gap) * 0.6
      ? 'egress-only' : 'downstream';
  };
  const frameInterval = (gap: BrowserGap) => {
    const since = gap.previousRtp === undefined ? undefined :
      egress.findLast(packet => packet.marker && packet.timestamp === gap.previousRtp && packet.at <= gap.since);
    const at = gap.nextRtp === undefined ? undefined :
      egress.find(packet => packet.marker && packet.timestamp === gap.nextRtp && packet.at > (since?.at ?? gap.since - 70));
    return {since: since?.at ?? gap.since - (kind === 'video' ? 70 : 0),
      at: at?.at ?? gap.at - (kind === 'video' ? 70 : 0)};
  };

  const senderLayerStop = (gap: Interval) => {
    if (kind !== 'video' || elapsed(gap) <= 300) return;
    const high = layers.findLast(change => change.at <= gap.since && change.spatial !== null)?.spatial;
    if (high == null) return;
    const downswitch = layers.find(change => change.at > gap.since &&
      change.spatial !== null && change.spatial !== high);
    if (!downswitch || downswitch.spatial == null || downswitch.spatial >= high ||
        Math.abs(downswitch.at - gap.at) > 150) return;
    const low = downswitch.spatial;

    const flatFrom = gap.since + 150;
    const flatTo = gap.at - 100;
    if (flatTo <= flatFrom) return;
    const first = samples.findLastIndex(sample => sample.at <= flatFrom);
    const last = samples.findIndex(sample => sample.at >= flatTo);
    if (first < 0 || last <= first || samples[first].at < gap.since - 100 ||
        samples[last].at > gap.at + 150) return;
    const upper = samples[first].encodings.find(row => row.layer === high);
    const lower = samples[first].encodings.find(row => row.layer === low);
    if (!upper || !lower) return;
    const encoding = (sample: EncodingSample, layer: number, ssrc: number) =>
      sample.encodings.find(row => row.ssrc === ssrc && row.layer === layer);
    for (let i = first + 1; i <= last; i++) {
      if (samples[i].at - samples[i - 1].at > 250 ||
          encoding(samples[i], high, upper.ssrc)?.packets !== upper.packets ||
          !encoding(samples[i], low, lower.ssrc)) return;
    }
    if (encoding(samples[last], low, lower.ssrc)!.packets <= lower.packets) return;
    const lastUpper = ingress.findLast(packet => packet.ssrc === upper.ssrc && packet.at <= gap.at);
    if (!lastUpper || Math.abs(lastUpper.at - gap.since) > 120) return;
    const lowerPackets = ingress.filter(packet => packet.ssrc === lower.ssrc);
    if (packetGaps(lowerPackets, gap, false).some(interval => elapsed(interval) > 300)) return;
    return {from: high, to: low, upperSsrc: upper.ssrc, lowerSsrc: lower.ssrc,
      lastUpperAt: lastUpper.at, switchAt: downswitch.at};
  };

  return {
    available: true,
    classification: (gap: BrowserGap) => classify(frameInterval(gap)),
    screenGap(gap: BrowserGap, sendPath?: ScreenPath, receivePath?: ScreenPath) {
      if (kind !== 'video') return;
      const match = matchScreenGap(gap, ingress, egress);
      if (!match) return;
      const pathInterval = {since: match.input.since, at: gap.at};
      const encoderDrop = match.nativeAccountsForGap && encoderCountersFlat(samples, match.input, match.senderSsrc) &&
        stablePath(sendPath, pathInterval) && stablePath(receivePath, pathInterval);
      return {...match, encoderDrop};
    },
    layerStop(gap: BrowserGap) {
      if (!gap.progressDelta || gap.progressDelta < 1) return;
      const frameGap = frameInterval(gap);
      const nativeGap = markerGaps.find(row =>
        Math.abs(row.since - frameGap.since) <= 120 && Math.abs(row.at - frameGap.at) <= 120 &&
        Math.abs(elapsed(row) - elapsed(gap)) <= 120);
      return nativeGap && senderLayerStop(nativeGap);
    },
    nativeGaps: [...outbound, ...(markerGaps === outbound ? [] : markerGaps)]
      .filter(gap => elapsed(gap) > 300 && classify(gap) === 'egress-only')
      .filter((gap, i, gaps) => !gaps.slice(0, i).some(prior => overlap(prior, gap) >= 0.9 * elapsed(gap)))
      .map(gap => ({...gap, layerStop: senderLayerStop(gap)})),
  };
}
