import type {Device, types} from 'mediasoup-client';

export type TransportSlot = 'send' | 'recv' | 'recv-audio';

type Profile = {
  rtpCapabilities: types.RtpCapabilities;
  separateReceiveKinds?: boolean;
  transports?: Partial<Record<TransportSlot, types.TransportOptions>>;
};

type Ice = {
  iceServers: RTCIceServer[];
  iceTransportPolicy?: RTCIceTransportPolicy;
};

type Adapters = {
  createDevice(routerRtpCapabilities?: types.RtpCapabilities): Promise<Device>;
  isCurrent(generation: number): boolean;
  obsoleteSetup(): Error;
  request(method: string, data: unknown): Promise<unknown>;
  recordPhase(id: string, phase: string, at: number, generation: number): void;
  now?: () => number;
  maxReplacementsPerWindow?: number;
  replacementWindowMs?: number;
  baseReplacementCooldownMs?: number;
  produceRetryDeadlineMs?: number;
  produceRetryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

type RepairBudgetState = {
  blocked: boolean;
  history: number[];
  lastAt: number;
  consecutive: number;
};

type ProducePayload = {transportId: string; kind: types.MediaKind; rtpParameters: types.RtpParameters; source: unknown; paused?: true; replaces?: string};
export class TransportLifecycle {
  ice: Ice = {iceServers: []};
  private device?: Device;
  private splitReceive = false;
  private transports: Partial<Record<TransportSlot, types.Transport>> = {};
  private allocatedSlots = new Set<TransportSlot>();
  private repairBudgets = new Map<TransportSlot, RepairBudgetState>();

  constructor(private readonly adapters: Adapters) {}

  private now() { return this.adapters.now?.() ?? Date.now(); }
  private maxReplacements() { return this.adapters.maxReplacementsPerWindow ?? 3; }
  private windowMs() { return this.adapters.replacementWindowMs ?? 10 * 60_000; }
  private baseCooldownMs() { return this.adapters.baseReplacementCooldownMs ?? 30_000; }

  private budgetFor(slot: TransportSlot): RepairBudgetState {
    let state = this.repairBudgets.get(slot);
    if (!state) {
      state = {blocked: false, history: [], lastAt: 0, consecutive: 0};
      this.repairBudgets.set(slot, state);
    }
    const cutoff = this.now() - this.windowMs();
    while (state.history.length && state.history[0] < cutoff) state.history.shift();
    if (!state.history.length && !state.blocked) state.consecutive = 0;
    return state;
  }

  private cooldownMs(state: RepairBudgetState) {
    if (state.consecutive <= 0) return 0;
    return Math.min(this.windowMs(), this.baseCooldownMs() * 2 ** (state.consecutive - 1));
  }

  get send() { return this.transports.send; }
  get rtpCapabilities() { return this.device?.rtpCapabilities; }
  get sendRtpCapabilities() { return this.device?.sendRtpCapabilities; }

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
    const needSend = canPublish(actions), needRecv = actions.has('subscribe'), eager = profile.transports;
    const earlySlots: TransportSlot[] = [];
    if (needSend && !eager?.send) earlySlots.push('send');
    if (needRecv && !eager?.recv && profile.separateReceiveKinds !== true) earlySlots.push('recv');
    const [loadResult, ...earlyResults] = await Promise.allSettled([
      this.load(profile, generation, 'join'),
      ...earlySlots.map(slot => this.requestTransportOptions(slot, false)),
    ]);
    const earlyOptions = new Map<TransportSlot, types.TransportOptions>();
    let firstError: unknown = loadResult.status === 'rejected' ? loadResult.reason : undefined;
    earlyResults.forEach((r, i) => {
      if (r.status === 'fulfilled') earlyOptions.set(earlySlots[i], r.value);
      else if (firstError === undefined) firstError = r.reason;
    });
    if (firstError !== undefined || !this.adapters.isCurrent(generation)) {
      await Promise.allSettled([...earlyOptions.values()].map(o => this.adapters.request('closeTransport', {transportId: o.id})));
      if (firstError !== undefined) throw firstError;
      this.checkSetup(generation);
    }
    const needed: TransportSlot[] = [...(needSend ? ['send' as const] : []), ...(needRecv ? (this.splitReceive ? ['recv' as const, 'recv-audio' as const] : ['recv' as const]) : [])];
    const toAllocate: TransportSlot[] = [];
    for (const slot of needed) {
      const preloaded = eager?.[slot] ?? earlyOptions.get(slot);
      if (preloaded) this.attach(slot, preloaded, ice);
      else toAllocate.push(slot);
    }
    if (toAllocate.length) await Promise.all(toAllocate.map(slot => this.allocate(slot, generation, 'join', ice)));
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

  canReplace(slot: TransportSlot) {
    if (!this.transports[slot] || !this.device) return false;
    return this.canConsumeBudget(this.budgetFor(slot), this.now());
  }

  private canConsumeBudget(state: RepairBudgetState, now: number) {
    if (state.blocked && now - state.lastAt < this.cooldownMs(state)) return false;
    if (state.history.length >= this.maxReplacements()) return false;
    if (state.lastAt > 0 && now - state.lastAt < this.cooldownMs(state)) return false;
    return true;
  }

  markHealthy(slot: TransportSlot) {
    const state = this.budgetFor(slot);
    if (!state.blocked) return;
    if (this.now() - state.lastAt >= this.cooldownMs(state)) {
      state.blocked = false;
    }
  }

  async replace(slot: TransportSlot, generation: number, releaseMedia: (retired: types.Transport) => boolean | void) {
    if (!this.adapters.isCurrent(generation)) return;
    if (!this.device) return;
    const old = this.transports[slot];
    if (!old && !this.allocatedSlots.has(slot)) return;
    const state = this.budgetFor(slot);
    const now = this.now();
    if (state.blocked) {
      if (now - state.lastAt < this.cooldownMs(state)) return;
      state.blocked = false;
    }
    if (!this.canConsumeBudget(state, now)) return;
    const prevLastAt = state.lastAt;
    const prevConsecutive = state.consecutive;
    state.blocked = true;
    state.history.push(now);
    state.lastAt = now;
    state.consecutive++;

    if (old) {
      if (slot === 'send') releaseMedia(old);
      delete this.transports[slot];
      const held = slot !== 'send' && releaseMedia(old);
      if (!held) old.close();
      await this.adapters.request('closeTransport', {transportId: old.id}).catch(() => {});
    }
    const refund = () => {
      state.blocked = false;
      state.history.pop();
      state.lastAt = prevLastAt;
      state.consecutive = prevConsecutive;
    };
    try {
      const replacement = await this.allocate(slot, generation, 'active');
      if (!replacement) refund();
      return replacement;
    } catch (error) {
      refund();
      throw error;
    }
  }

  dispose() {
    this.repairBudgets.clear();
    this.allocatedSlots.clear();
    for (const transport of this.all()) transport?.close();
    this.transports = {};
    this.splitReceive = false;
    this.device = undefined;
  }

  private checkSetup(generation: number) {
    if (!this.adapters.isCurrent(generation)) throw this.adapters.obsoleteSetup();
  }

  private ensureCurrent(generation: number, operation: 'join' | 'active') {
    if (operation === 'join') {
      this.checkSetup(generation);
      return true;
    }
    return this.adapters.isCurrent(generation);
  }

  private async load(profile: Profile, generation: number, operation: 'join' | 'active') {
    const device = await this.adapters.createDevice(profile.rtpCapabilities);
    if (!this.ensureCurrent(generation, operation)) return;
    this.device = device;
    this.splitReceive = profile.separateReceiveKinds === true && device.handlerName === 'Firefox120';
    if (!device.loaded) await device.load({routerRtpCapabilities: profile.rtpCapabilities});
  }

  private attach(slot: TransportSlot, options: types.TransportOptions, ice?: Ice) {
    const device = this.device!;
    const transportOptions = {...options, ...(ice ?? this.ice)};
    const transport = slot === 'send' ? device.createSendTransport(transportOptions) : device.createRecvTransport(transportOptions);
    this.transports[slot] = transport;
    this.allocatedSlots.add(slot);
    return transport;
  }

  private async requestTransportOptions(slot: TransportSlot, splitReceive: boolean): Promise<types.TransportOptions> {
    const direction = slot === 'send' ? 'send' : 'recv';
    const data = direction === 'recv' && splitReceive
      ? {direction, receiveKind: slot === 'recv-audio' ? 'audio' : 'video'}
      : {direction};
    const rawOptions = await this.adapters.request('createTransport', data);
    // SAFETY: Server createTransport RPC returns mediasoup TransportOptions.
    return rawOptions as types.TransportOptions;
  }

  private async allocate(slot: TransportSlot, generation: number, operation: 'join' | 'active', ice?: Ice) {
    if (!this.ensureCurrent(generation, operation)) return;
    const options = await this.requestTransportOptions(slot, this.splitReceive);
    if (!this.ensureCurrent(generation, operation)) {
      await this.adapters.request('closeTransport', {transportId: options.id});
      return;
    }
    const transport = this.attach(slot, options, ice);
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
      const sleep = this.adapters.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
      const retryDeadlineMs = this.adapters.produceRetryDeadlineMs ?? 3500;
      const retryBaseMs = this.adapters.produceRetryBaseMs ?? 250;
      transport.on('produce', ({kind, rtpParameters, appData}, ok, fail) => {
        if (!isCurrent(generation)) return fail(new Error('Obsolete transport'));
        const payload: ProducePayload = {transportId: id, kind, rtpParameters, source: appData.source};
        if (appData.paused === true) payload.paused = true;
        if (typeof appData.replaces === 'string') payload.replaces = appData.replaces;
        void (async () => {
          const deadline = this.now() + retryDeadlineMs;
          for (let attempt = 0; ; attempt++) {
            try {
              const reply = await request('produce', payload);
              // SAFETY: Server produce RPC returns the created producer id object.
              ok(reply as {id: string});
              return;
            } catch (error) {
              const remaining = deadline - this.now();
              const errorCode = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
              if (
                remaining > 50 &&
                !transport.closed &&
                isCurrent(generation) &&
                errorCode === 'metering_unavailable'
              ) {
                const rawDelay = Math.min(1000, retryBaseMs * 2 ** attempt);
                const jittered = Math.round(rawDelay * (0.8 + Math.random() * 0.4));
                const waitMs = Math.min(jittered, remaining);
                await sleep(waitMs);
                if (transport.closed || !isCurrent(generation)) {
                  fail(new Error('Obsolete transport'));
                  return;
                }
                continue;
              }
              fail(error instanceof Error ? error : Error(String(error)));
              return;
            }
          }
        })();
      });
    }
  }
}

function canPublish(actions: ReadonlySet<string>) {
  return [...actions].some(action => action.startsWith('publish_'));
}
