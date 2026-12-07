import type {types} from 'mediasoup-client';

type RefreshTransport = Pick<types.Transport, 'id' | 'closed' | 'getStats' | 'updateIceServers' | 'restartIce'>;
type SenderRepair = {done: Promise<void>; renewed: boolean};

export type MediaRenewalReply = {
  actions: string[];
  expires_at: number;
  relayUnavailable?: boolean;
  iceServers?: RTCIceServer[];
  rtpCapabilities: types.RtpCapabilities;
  separateReceiveKinds?: boolean;
  producers?: {id: string; connection?: string; expected?: boolean}[];
};

type RenewalAdapters = {
  isCurrent(): boolean;
  applyActions(actions: string[]): boolean;
  transports: {
    ice: {iceServers: RTCIceServer[]; iceTransportPolicy?: RTCIceTransportPolicy};
    all(): readonly [RefreshTransport | undefined, RefreshTransport | undefined, RefreshTransport | undefined];
  };
  selectIceServers(servers: RTCIceServer[]): RTCIceServer[];
  senderRepairs(): Iterable<SenderRepair>;
  restartIce(id: string): Promise<types.IceParameters>;
  selectionFailed(): Error;
  expand(reply: MediaRenewalReply): Promise<void>;
  restoreSubscriptions(reply: MediaRenewalReply): Promise<void>;
  schedule(expires: number): void;
  close(error?: unknown): void;
  reportError(error: Error): void;
};

export async function renewMedia(reply: MediaRenewalReply, adapters: RenewalAdapters) {
  const {isCurrent, transports} = adapters;
  const subscribed = adapters.applyActions(reply.actions);
  const refreshIce = reply.relayUnavailable !== true;
  if (refreshIce) transports.ice = {...transports.ice, iceServers: adapters.selectIceServers(reply.iceServers ?? [])};

  try {
    const repairs = Array.from(adapters.senderRepairs(), repair => {
      repair.renewed = true;
      return repair.done;
    });
    const blockedSender = repairs.length > 0;
    const refresh = transports.all().map(async (transport, index) => {
      if (!refreshIce) return;
      if (index === 0 && blockedSender) await Promise.all(repairs);
      if (!isCurrent() || !transport || transport.closed) return;
      const previous = await relayState(transport);
      if (!isCurrent() || transport.closed) return;
      await transport.updateIceServers({iceServers: transports.ice.iceServers});
      if (!isCurrent() || transport.closed) return;
      const iceParameters = await adapters.restartIce(transport.id);
      if (!isCurrent() || transport.closed) return;
      await transport.restartIce({iceParameters});
      if (previous?.relay) {
        // SDP completion precedes nomination. Keep media on the old path until
        // the new allocation is selected.
        const deadline = Date.now() + 5000;
        while (isCurrent() && !transport.closed) {
          const current = await relayState(transport);
          if (current?.relay) {
            // A stats ID or ICE username can change without moving the TURN
            // allocation. Compare the relay ports when the browser exposes both.
            const fresh = previous.port && current.port
              ? previous.port !== current.port
              : previous.ufrag && current.ufrag
                ? previous.ufrag !== current.ufrag
                : previous.id !== current.id;
            if (fresh) break;
          }
          if (Date.now() >= deadline) throw adapters.selectionFailed();
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
    });
    if (blockedSender) {
      // The ACK waits for receive nomination while the send refresh stays
      // queued behind the track repair on the same transport.
      void refresh[0].catch(error => {
        if (isCurrent()) {
          adapters.close();
          adapters.reportError(error as Error);
        }
      });
      await Promise.all(refresh.slice(1));
    } else await Promise.all(refresh);

    if (!isCurrent()) return;
    await adapters.expand(reply);
    if (!isCurrent()) return;
    if (!subscribed && reply.actions.includes('subscribe')) await adapters.restoreSubscriptions(reply);
    if (isCurrent()) adapters.schedule(reply.expires_at);
  } catch (error) {
    if (isCurrent()) adapters.close(error);
    throw error;
  }
}

async function relayState(transport: RefreshTransport): Promise<{id: string; ufrag?: string; port?: number; relay: boolean} | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stats: RTCStatsReport | undefined;
  try {
    stats = await Promise.race([
      transport.getStats(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  if (!stats) return undefined;
  const rows = [...stats.values()];
  const active = rows.find(row => row.type === 'transport' && row.selectedCandidatePairId);
  const pair = active ? stats.get(active.selectedCandidatePairId)
    : rows.find(row => row.type === 'candidate-pair' && row.selected === true)
    ?? rows.find(row => row.type === 'candidate-pair' && row.nominated && row.state === 'succeeded');
  const local = pair && stats.get(pair.localCandidateId);
  return local ? {id: local.id, ufrag: local.usernameFragment, port: local.port, relay: local.candidateType === 'relay'} : undefined;
}
