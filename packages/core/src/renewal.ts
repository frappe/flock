import type {types} from 'mediasoup-client';
import {selectCandidatePair} from './media-health.js';

type RefreshTransport = Pick<types.Transport, 'id' | 'closed' | 'getStats' | 'updateIceServers' | 'restartIce'>;
type SenderRepair = {done: Promise<void>; renewed: boolean};
type RelayInfo = {id: string; ufrag?: string; port?: number; relay: boolean};

export type MediaRenewalReply = {
  actions: string[];
  expires_in: number;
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

const isClosed = (t: RefreshTransport) => t.closed;

function isFreshRelay(previous: RelayInfo, current: RelayInfo): boolean {
  if (previous.port && current.port) return previous.port !== current.port;
  if (previous.ufrag && current.ufrag) return previous.ufrag !== current.ufrag;
  return previous.id !== current.id;
}

async function waitForFreshRelay(transport: RefreshTransport, previous: RelayInfo, adapters: RenewalAdapters): Promise<void> {
  const deadline = Date.now() + 5000;
  while (adapters.isCurrent() && !isClosed(transport)) {
    const current = await relayState(transport);
    if (current?.relay && isFreshRelay(previous, current)) return;
    if (Date.now() >= deadline) throw adapters.selectionFailed();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function refreshTransport(
  transport: RefreshTransport | undefined,
  adapters: RenewalAdapters,
  waitBefore?: Promise<unknown>,
): Promise<void> {
  if (waitBefore) await waitBefore;
  if (!adapters.isCurrent() || !transport || isClosed(transport)) return;
  const previous = await relayState(transport);
  if (!adapters.isCurrent() || isClosed(transport)) return;
  await transport.updateIceServers({iceServers: adapters.transports.ice.iceServers});
  if (!adapters.isCurrent() || isClosed(transport)) return;
  const iceParameters = await adapters.restartIce(transport.id);
  if (!adapters.isCurrent() || isClosed(transport)) return;
  await transport.restartIce({iceParameters});
  if (previous?.relay) await waitForFreshRelay(transport, previous, adapters);
}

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
    const tasks = refreshIce
      ? transports.all().map((t, i) => refreshTransport(t, adapters, i === 0 && blockedSender ? Promise.all(repairs) : undefined))
      : [];
    const sendTask = tasks.at(0);
    if (blockedSender && sendTask !== undefined) {
      void sendTask.catch(error => {
        if (isCurrent()) {
          adapters.close();
          adapters.reportError(error instanceof Error ? error : new Error(String(error)));
        }
      });
      await Promise.all(tasks.slice(1));
    } else {
      await Promise.all(tasks);
    }

    if (!isCurrent()) return;
    await adapters.expand(reply);
    if (!isCurrent()) return;
    if (!subscribed && reply.actions.includes('subscribe')) await adapters.restoreSubscriptions(reply);
    if (isCurrent()) adapters.schedule(reply.expires_in);
  } catch (error) {
    if (isCurrent()) adapters.close(error);
    throw error;
  }
}

async function relayState(transport: RefreshTransport): Promise<RelayInfo | undefined> {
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
  const {local} = selectCandidatePair(stats);
  return local?.id ? {id: local.id, ufrag: local.usernameFragment, port: local.port, relay: local.candidateType === 'relay'} : undefined;
}
