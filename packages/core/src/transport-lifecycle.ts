import type {Device, types} from 'mediasoup-client';

export type TransportSlot = 'send' | 'recv' | 'recv-audio';

type Profile = {
  rtpCapabilities: types.RtpCapabilities;
  separateReceiveKinds?: boolean;
};

type Ice = {
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
};

type Adapters = {
  createDevice(): Promise<Device>;
  isCurrent(generation: number): boolean;
  obsoleteSetup(): Error;
  request(method: string, data: unknown): Promise<any>;
  recordPhase(id: string, phase: string, at: number, generation: number): void;
};

export class TransportLifecycle {
  ice: Ice = {iceServers: []};
  private device?: Device;
  private splitReceive = false;
  private transports: Partial<Record<TransportSlot, types.Transport>> = {};
  private repaired = new Set<TransportSlot>();

  constructor(private readonly adapters: Adapters) {}

  get send() { return this.transports.send; }
  get rtpCapabilities() { return this.device?.rtpCapabilities; }

  all() {
    return [this.transports.send, this.transports.recv, this.transports['recv-audio']] as const;
  }

  receiveSlot(kind?: string): 'recv' | 'recv-audio' {
    return this.splitReceive && kind === 'audio' ? 'recv-audio' : 'recv';
  }

  canRoute(kind?: string) {
    return !this.splitReceive || !!kind;
  }

  receive(kind?: string) {
    return this.transports[this.receiveSlot(kind)];
  }

  async prepare(profile: Profile, actions: ReadonlySet<string>, ice: Ice, generation: number) {
    this.ice = ice;
    if (!actions.size) return;
    await this.load(profile, generation, 'join');
    this.checkSetup(generation);
    if (canPublish(actions)) await this.allocate('send', generation, 'join', ice);
    if (actions.has('subscribe')) {
      await this.allocate('recv', generation, 'join', ice);
      if (this.splitReceive) await this.allocate('recv-audio', generation, 'join', ice);
    }
    // Admission wires all slots together after the last allocation.
    this.checkSetup(generation);
    for (const transport of this.all()) {
      if (transport) this.wire(transport, transport.direction, generation, true);
    }
  }

  async expand(profile: Profile, actions: ReadonlySet<string>, generation: number, receiveAdded: () => Promise<void>) {
    if (!this.send && canPublish(actions)) {
      if (!this.device) await this.load(profile, generation, 'active');
      await this.allocate('send', generation, 'active');
    }
    if (this.transports.recv || !actions.has('subscribe') || !this.adapters.isCurrent(generation)) return;
    if (!this.device) await this.load(profile, generation, 'active');
    if (!await this.allocate('recv', generation, 'active')) return;
    if (this.splitReceive && !this.transports['recv-audio']) await this.allocate('recv-audio', generation, 'active');
    if (this.adapters.isCurrent(generation)) await receiveAdded();
  }

  /** Whether replace() would replace this slot now (once per slot per generation). */
  canReplace(slot: TransportSlot) { return !this.repaired.has(slot) && !!this.transports[slot] && !!this.device; }

  async replace(slot: TransportSlot, generation: number, releaseMedia: () => void) {
    if (!this.adapters.isCurrent(generation) || this.repaired.has(slot)) return;
    this.repaired.add(slot);
    const old = this.transports[slot];
    if (!old || !this.device) return;

    // Producers retain their tracks before the send slot is detached. Receivers
    // lose routing before their callbacks can enqueue more subscriptions.
    if (slot === 'send') releaseMedia();
    delete this.transports[slot];
    if (slot !== 'send') releaseMedia();
    old.close();
    await this.adapters.request('closeTransport', {transportId: old.id});
    return this.allocate(slot, generation, 'active');
  }

  dispose() {
    this.repaired.clear();
    for (const transport of this.all()) transport?.close();
    this.transports = {};
    this.splitReceive = false;
    this.device = undefined;
  }

  private checkSetup(generation: number) {
    if (!this.adapters.isCurrent(generation)) throw this.adapters.obsoleteSetup();
  }

  private async load(profile: Profile, generation: number, operation: 'join' | 'active') {
    const device = await this.adapters.createDevice();
    if (operation === 'join') this.checkSetup(generation);
    else if (!this.adapters.isCurrent(generation)) return;
    this.device = device;
    this.splitReceive = profile.separateReceiveKinds === true && device.handlerName === 'Firefox120';
    await device.load({routerRtpCapabilities: profile.rtpCapabilities});
  }

  private async allocate(slot: TransportSlot, generation: number, operation: 'join' | 'active', ice?: Ice) {
    if (operation === 'join') this.checkSetup(generation);
    else if (!this.adapters.isCurrent(generation)) return;
    const device = this.device!;
    const direction = slot === 'send' ? 'send' : 'recv';
    const data = direction === 'recv' && this.splitReceive
      ? {direction, receiveKind: slot === 'recv-audio' ? 'audio' : 'video'}
      : {direction};
    const options = await this.adapters.request('createTransport', data);
    if (operation === 'join') this.checkSetup(generation);
    else if (!this.adapters.isCurrent(generation)) {
      await this.adapters.request('closeTransport', {transportId: options.id});
      return;
    }
    const transportOptions = {...options, ...(ice ?? this.ice)};
    const transport = slot === 'send' ? device.createSendTransport(transportOptions) : device.createRecvTransport(transportOptions);
    this.transports[slot] = transport;
    if (operation === 'active') this.wire(transport, slot, generation, false);
    return transport;
  }

  private wire(transport: types.Transport, phaseDirection: TransportSlot, generation: number, joining: boolean) {
    const {id} = transport;
    const {isCurrent, recordPhase, request} = this.adapters;
    transport.on('connectionstatechange', state => recordPhase(id, `${phaseDirection}:${state}`, Date.now(), generation));
    transport.observer.on('close', () => recordPhase(id, `${phaseDirection}:closed`, Date.now(), generation));
    transport.on('connect', ({dtlsParameters}, ok, fail) => {
      if (!isCurrent(generation)) return fail(new Error('Obsolete transport'));
      const connecting = request('connectTransport', {transportId: id, dtlsParameters});
      if (joining) connecting.then(() => ok(), fail);
      else connecting.then(ok, fail);
    });
    if (transport.direction === 'send') {
      transport.on('produce', ({kind, rtpParameters, appData}, ok, fail) => {
        if (!isCurrent(generation)) return fail(new Error('Obsolete transport'));
        request('produce', {transportId: id, kind, rtpParameters, source: appData.source}).then(ok, fail);
      });
    }
  }
}

function canPublish(actions: ReadonlySet<string>) {
  return [...actions].some(action => action.startsWith('publish_'));
}
