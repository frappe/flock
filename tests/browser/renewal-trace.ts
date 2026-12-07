type TraceRow = {
  event: string;
  pc?: number;
  state?: string;
  kind?: string;
  detach?: boolean;
  type?: string;
  producerId?: string;
  presented?: number;
  presentationTime?: number;
  receiveTime?: number;
  captureTime?: number;
  rtpTimestamp?: number;
  mediaTime?: number;
  demand?: unknown;
  encodings?: unknown;
  statsAt?: number;
  pair?: string;
  candidateType?: string;
  bytesSent?: number;
  bytesReceived?: number;
  source?: string;
  ssrc?: number;
  rid?: string;
  packets?: number;
  frames?: number;
  framesSent?: number;
  width?: number;
  height?: number;
  targetBitrate?: number;
  qualityLimitationReason?: string;
  keyFrames?: number;
  sourceFrames?: unknown;
  active?: boolean;
  plis?: number;
  nacks?: number;
};

export function installRenewalTrace() {
  const trace: (TraceRow & {at: number})[] = [];
  const peerIndices = new WeakMap<RTCPeerConnection, number>();
  let nextPeer = 0;
  const now = () => performance.timeOrigin + performance.now();
  const mark = (row: TraceRow) => trace.push({at: now(), ...row});
  const identify = (pc: RTCPeerConnection) => {
    let index = peerIndices.get(pc);
    if (index === undefined) {
      index = nextPeer++;
      peerIndices.set(pc, index);
      pc.addEventListener('iceconnectionstatechange', () => {
        mark({event: 'ice-state', pc: index, state: pc.iceConnectionState});
      });
    }
    return index;
  };
  (window as any).renewalTrace = {trace, mark, identify};

  const proto = RTCPeerConnection.prototype;
  const configure = proto.setConfiguration;
  proto.setConfiguration = function(config) {
    mark({event: 'setConfiguration:begin', pc: identify(this)});
    try {
      configure.call(this, config);
    } finally {
      mark({event: 'setConfiguration:end', pc: identify(this)});
    }
  };

  const sender = RTCRtpSender.prototype;
  const replaceTrack = sender.replaceTrack;
  sender.replaceTrack = function(track) {
    const kind = this.track?.kind ?? track?.kind;
    mark({event: 'replaceTrack:begin', kind, detach: track === null});
    const work = replaceTrack.call(this, track);
    void work.then(() => mark({event: 'replaceTrack:end', kind}),
      () => mark({event: 'replaceTrack:error', kind}));
    return work;
  };

  for (const method of ['setLocalDescription', 'setRemoteDescription'] as const) {
    const original = proto[method];
    proto[method] = function(this: RTCPeerConnection, ...args: unknown[]) {
      const pc = identify(this);
      mark({event: method + ':begin', pc, type: (args[0] as RTCSessionDescriptionInit)?.type});
      const work = (original as (...callArgs: unknown[]) => Promise<void>).apply(this, args);
      void work?.then(() => mark({event: method + ':end', pc}),
        () => mark({event: method + ':error', pc}));
      return work;
    } as typeof original;
  }
}

export function startRenewalTrace() {
  const w = window as any;
  const {mark, identify} = w.renewalTrace;
  for (const element of document.querySelectorAll<HTMLVideoElement>('#remote video')) {
    if (!element.requestVideoFrameCallback) continue;
    const frame: VideoFrameRequestCallback = (_now, info) => {
      mark({
        event: 'frame', producerId: element.id, presented: info.presentedFrames,
        presentationTime: performance.timeOrigin + info.presentationTime,
        receiveTime: info.receiveTime === undefined ? undefined : performance.timeOrigin + info.receiveTime,
        captureTime: info.captureTime === undefined ? undefined : performance.timeOrigin + info.captureTime,
        rtpTimestamp: info.rtpTimestamp, mediaTime: info.mediaTime,
      });
      if (element.isConnected && !w.renewalTrace.done) element.requestVideoFrameCallback(frame);
    };
    element.requestVideoFrameCallback(frame);
  }

  const Processor = w.MediaStreamTrackProcessor;
  const readers: ReadableStreamDefaultReader<VideoFrame>[] = [];
  if (Processor) {
    for (const element of document.querySelectorAll<HTMLVideoElement>('#remote video')) {
      const track = (element.srcObject as MediaStream).getVideoTracks()[0];
      const reader: ReadableStreamDefaultReader<VideoFrame> =
        new Processor({track, maxBufferSize: 1}).readable.getReader();
      readers.push(reader);
      void (async () => {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          mark({event: 'decoded', producerId: element.id, mediaTime: item.value.timestamp});
          item.value.close();
        }
      })();
    }
  }
  w.renewalTrace.readers = readers;

  const lastReports = new Map<string, number>();
  let lastDemand: string | undefined;
  const lastParameters = new Map<string, string>();
  const poll = async () => {
    try {
      const demand = [...w.finch.senderDemand.entries()];
      const demandKey = JSON.stringify(demand);
      if (demandKey !== lastDemand) {
        lastDemand = demandKey;
        mark({event: 'senderDemand', demand});
      }
      for (const pc of w.peers as RTCPeerConnection[]) {
        const index = identify(pc);
        const tracks = Object.entries(w.finch.localTracks()) as [string, MediaStreamTrack][];
        const cameras = [...w.finch.publications.entries()]
          .filter(([source, producer]) => source === 'camera' && pc.getSenders().includes(producer.rtpSender)) as
          [string, {id: string; track: MediaStreamTrack; rtpSender: RTCRtpSender}][];
        for (const [, camera] of cameras) {
          const encodings = camera.rtpSender.getParameters().encodings.map(({rid, active}) => ({rid, active}));
          const key = JSON.stringify(encodings);
          if (lastParameters.get(camera.id) !== key) {
            lastParameters.set(camera.id, key);
            mark({event: 'cameraEncodings', producerId: camera.id, encodings});
          }
        }
        const stats = await pc.getStats();
        for (const row of stats.values()) {
          const key = index + ':' + row.id;
          if (lastReports.get(key) === row.timestamp) continue;
          if (row.type === 'transport' && row.selectedCandidatePairId) {
            const pair = stats.get(row.selectedCandidatePairId);
            const candidate = pair && stats.get(pair.localCandidateId);
            mark({
              event: 'ice-path', pc: index, statsAt: row.timestamp,
              pair: row.selectedCandidatePairId, candidateType: candidate?.candidateType,
              bytesSent: pair?.bytesSent, bytesReceived: pair?.bytesReceived,
            });
          } else if (row.type === 'outbound-rtp') {
            if (/rtx$/i.test(stats.get(row.codecId)?.mimeType ?? '')) continue;
            const source = stats.get(row.mediaSourceId);
            const camera = cameras.find(([, producer]) => producer.track.id === source?.trackIdentifier)?.[1];
            mark({
              event: 'outbound', pc: index, statsAt: row.timestamp,
              source: tracks.find(([, track]) => track.id === source?.trackIdentifier)?.[0],
              producerId: camera?.id, kind: row.kind ?? row.mediaType, ssrc: row.ssrc, rid: row.rid,
              packets: row.packetsSent, frames: row.framesEncoded, framesSent: row.framesSent,
              width: row.frameWidth, height: row.frameHeight, targetBitrate: row.targetBitrate,
              qualityLimitationReason: row.qualityLimitationReason,
              keyFrames: row.keyFramesEncoded, sourceFrames: source?.frames,
              active: row.active, plis: row.pliCount, nacks: row.nackCount,
            });
          }
          lastReports.set(key, row.timestamp);
        }
      }
    } finally {
      if (!w.renewalTrace.done) w.renewalTrace.timer = setTimeout(poll, 40);
    }
  };
  void poll();
}

export function finishRenewalTrace() {
  const trace = (window as any).renewalTrace;
  if (!trace) return [];
  trace.done = true;
  clearTimeout(trace.timer);
  for (const reader of trace.readers ?? []) void reader.cancel();
  return trace.trace;
}
