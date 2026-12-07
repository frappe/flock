type GapInterval = {
  producerId: string;
  since: number;
  at: number;
  previousRtp?: number;
  nextRtp?: number;
  progressDelta?: number;
};

type TrackGap = {
  kind: 'audio' | 'video';
  producerId: string;
  count: number;
  last: number;
  worst: number;
  worstSince?: number;
  worstAt?: number;
  stopped?: boolean;
  endedAt?: number;
  startedAt: number;
  intervals?: GapInterval[];
  lastRtp?: number;
};

export function startRenewalObserver({denied, collectIntervals}: {denied: string[]; collectIntervals: boolean}) {
  const w = window as any;
  const call = w.finch;
  const gaps: Record<string, TrackGap> = {};
  const closed: string[] = [];
  const callbacks = new Map<HTMLVideoElement, number>();
  let timer: number;
  let sample: Promise<void>;
  let stopped = false;
  let sampleError: unknown;

  const recordGap = (gap: TrackGap, now: number, nextRtp?: number, progressDelta?: number) => {
    if (collectIntervals && now - gap.last > 150) {
      (gap.intervals ??= []).push({producerId: gap.producerId, since: performance.timeOrigin + gap.last,
        at: performance.timeOrigin + now, previousRtp: gap.lastRtp, nextRtp, progressDelta});
    }
    if (now - gap.last <= gap.worst) return;
    gap.worst = now - gap.last;
    gap.worstSince = performance.timeOrigin + gap.last;
    gap.worstAt = performance.timeOrigin + now;
  };
  const trackKey = (producerId: string) => {
    const publication = call.getPublications().find((p: any) => p.id === producerId);
    return publication && (publication.connection + ':' + publication.source);
  };
  const progress = (key: string, producerId: string, kind: TrackGap['kind'], count: number, now: number, rtp?: number) => {
    const nextGap: TrackGap = {kind, producerId, count, last: now, startedAt: performance.timeOrigin + now, worst: 0};
    if (collectIntervals) nextGap.lastRtp = rtp;
    const gap = gaps[key] ??= nextGap;
    if (gap.stopped || now <= gap.last || (producerId === gap.producerId && count === gap.count)) return;
    recordGap(gap, now, rtp, kind === 'video' && producerId === gap.producerId ? count - gap.count : undefined);
    if (collectIntervals) gap.lastRtp = rtp;
    gap.producerId = producerId;
    gap.count = count;
    gap.last = now;
  };

  const watchVideo = (element: HTMLVideoElement) => {
    if (callbacks.has(element)) return;
    const onFrame: VideoFrameRequestCallback = (_now, frame) => {
      const key = trackKey(element.id);
      if (key) progress(key, element.id, 'video', frame.presentedFrames, frame.presentationTime, collectIntervals ? frame.rtpTimestamp : undefined);
      if (!stopped && element.isConnected)
        callbacks.set(element, element.requestVideoFrameCallback(onFrame));
    };
    callbacks.set(element, element.requestVideoFrameCallback(onFrame));
  };

  const oldClosed = call.onTrackClosed;
  call.onTrackClosed = (id: string) => {
    closed.push(id);
    if (denied.includes(id)) {
      for (const gap of Object.values(gaps)) {
        if (gap.producerId !== id) continue;
        const now = performance.now();
        recordGap(gap, now);
        gap.endedAt = performance.timeOrigin + now;
        gap.stopped = true;
      }
    }
    oldClosed?.(id);
  };

  const readAudio = async () => {
    const elements = new Map<string, HTMLAudioElement>();
    for (const element of document.querySelectorAll<HTMLAudioElement>('#remote audio')) {
      const track = (element.srcObject as MediaStream)?.getAudioTracks()[0];
      if (track) elements.set(track.id, element);
    }
    for (const pc of w.peers as RTCPeerConnection[]) {
      if (pc.signalingState === 'closed' || !pc.getReceivers().some(receiver => elements.has(receiver.track.id)))
        continue;
      for (const report of (await pc.getStats()).values()) {
        if (report.type !== 'inbound-rtp') continue;
        const element = elements.get(report.trackIdentifier);
        const count = report.totalSamplesReceived;
        const packetTime = report.lastPacketReceivedTimestamp;
        if (element && w.renewalTrace) {
          w.renewalTrace.mark({event: 'observer-audio', producerId: element.id, ssrc: report.ssrc,
            statsAt: report.timestamp, lastPacketAt: packetTime, samples: count,
            packets: report.packetsReceived});
        }
        if (!element || !Number.isFinite(count) || !Number.isFinite(packetTime) || count <= 0) continue;
        const key = trackKey(element.id);
        if (key) progress(key, element.id, 'audio', count, packetTime - performance.timeOrigin);
      }
    }
  };

  const poll = () => {
    for (const element of document.querySelectorAll<HTMLVideoElement>('#remote video')) watchVideo(element);
    sample = readAudio().catch(error => { sampleError = error; }).finally(() => {
      if (!stopped) timer = window.setTimeout(poll, 40);
    });
  };
  poll();

  w.renewalObservation = () => ({
    gaps, closed, status: document.querySelector('#status')?.textContent,
    sampleError: sampleError === undefined ? undefined : sampleError instanceof Error ? `${sampleError.name}: ${sampleError.message}` : typeof sampleError === 'string' ? sampleError : JSON.stringify(sampleError),
  });
  w.finishRenewalObservation = async () => {
    stopped = true;
    clearTimeout(timer);
    await sample;
    for (const [element, callback] of callbacks) element.cancelVideoFrameCallback(callback);
    const now = performance.now();
    for (const gap of Object.values(gaps)) if (!gap.stopped) {
      recordGap(gap, now);
      gap.endedAt = performance.timeOrigin + now;
    }
    return w.renewalObservation();
  };
}
