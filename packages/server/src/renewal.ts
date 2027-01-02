import {randomUUID} from 'node:crypto';
import {AuthError, type Grant} from './auth.js';

type Producer = {
  kind: string;
  appData: {source?: unknown};
  close(): void;
};

type Consumer = {
  producerId: string;
  close(): void;
};

type Receiver = {
  consumers: ReadonlyMap<string, Consumer>;
};

type ParticipantConnection<Transport> = Receiver & {
  grant: Grant;
  authority: number;
  shard: {lease: number};
  producers: Map<string, Producer>;
  consumers: Map<string, Consumer>;
  transports: ReadonlyMap<string, {transport: Transport}>;
  timer?: NodeJS.Timeout;
};

type GrantRequest = {
  token: unknown;
  project: string;
  room: string;
  protocol: 1;
  renew_connection: string;
  operation_id: string;
};

type RenewalAdapters<Transport, Peer, Relay> = {
  nowBoot(): number;
  nowWall(): number;
  consumeGrant(request: GrantRequest): Promise<Grant>;
  assertAuthority(): void;
  onGrantUpdated?(): void;
  refreshCaptions(connection: string, demoted: boolean): void;
  producerClosed(receiver: Peer, id: string): void;
  receiverEvicted(producerId: string): void;
  barrier(): Promise<void>;
  reconcile(): void;
  deadline(transport: Transport, authority: number, lease: number): Promise<void>;
  refreshOrigins(): Promise<void>;
  relay(grant: Grant): Relay;
  meterRenewal(connection: string, exp: number): void;
  expire(): void;
};

export async function renewParticipantConnection<Transport, Peer extends Receiver, Relay>(
  peer: ParticipantConnection<Transport>, peers: Iterable<Peer>, token: unknown,
  adapters: RenewalAdapters<Transport, Peer, Relay>,
) {
  const before = adapters.nowBoot();
  const {project, room, connection} = peer.grant;
  const grant = await adapters.consumeGrant({
    token, project, room, protocol: 1, renew_connection: connection, operation_id: randomUUID(),
  });
  adapters.assertAuthority();
  if (adapters.nowBoot() >= peer.authority) throw new AuthError('authority_expired', 'Late renewal');

  const demoted = peer.grant.role === 'cohost' && grant.role === 'member';
  peer.grant = grant;
  adapters.onGrantUpdated?.();
  adapters.refreshCaptions(grant.connection, demoted);
  if (closeDeniedMedia(peer, peers, adapters)) await adapters.barrier();
  adapters.reconcile();

  const next = before + (grant.exp * 1000 - adapters.nowWall()) - 100;
  for (const {transport} of peer.transports.values()) await adapters.deadline(transport, next, peer.shard.lease);
  peer.authority = next;
  if (peer.producers.size) await adapters.refreshOrigins();
  adapters.assertAuthority();
  const relay = adapters.relay(grant);
  adapters.meterRenewal(grant.connection, grant.exp);
  clearTimeout(peer.timer);
  peer.timer = setTimeout(() => adapters.expire(), Math.max(1, next - adapters.nowBoot()));
  return {grant, relay};
}

function closeDeniedMedia<Peer extends Receiver>(
  peer: ParticipantConnection<unknown>, peers: Iterable<Peer>,
  {producerClosed, receiverEvicted}: Pick<RenewalAdapters<unknown, Peer, unknown>, 'producerClosed' | 'receiverEvicted'>,
) {
  const publisher: Receiver = peer;
  const {actions} = peer.grant;
  let stopped = false;
  for (const [id, producer] of peer.producers) {
    const allowed = producer.kind === 'audio' ? actions.includes('publish_audio')
      : producer.appData.source === 'screen' ? actions.includes('publish_screen')
      : actions.includes('publish_video') && actions.includes('publish_screen');
    if (allowed) continue;
    for (const receiver of peers) {
      for (const consumer of Array.from(receiver.consumers.values())) {
        if (consumer.producerId === id) consumer.close();
      }
    }
    for (const other of peers) if (other !== publisher) producerClosed(other, id);
    producer.close();
    peer.producers.delete(id);
    stopped = true;
  }
  if (!actions.includes('subscribe')) {
    for (const [id, consumer] of peer.consumers) {
      consumer.close();
      peer.consumers.delete(id);
      stopped = true;
      receiverEvicted(consumer.producerId);
    }
  }
  return stopped;
}
