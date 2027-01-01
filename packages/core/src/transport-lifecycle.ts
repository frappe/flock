import type {Device, types} from 'mediasoup-client';

export type TransportSlot = 'send' | 'recv' | 'recv-audio';

type Profile = {
  rtpCapabilities: types.RtpCapabilities;
  separateReceiveKinds?: boolean;
  transports?: Partial<Record<TransportSlot, types.TransportOptions>>;
};

type Ice = {iceServers: RTCIceServer[]; iceTransportPolicy?: RTCIceTransportPolicy};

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

type RepairBudget = {blocked: boolean; history: number[]; lastAt: number; consecutive: number};
type ProducePayload = {
  transportId: string;
  kind: types.MediaKind;
  rtpParameters: types.RtpParameters;
  source: unknown;
  paused?: true;
  replaces?: string;
};

function canPublish(actions: ReadonlySet<string>): boolean {
  for (const action of actions) if (action.startsWith('publish_')) return true;
  return false;
}

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

export class TransportLifecycle {
  ice: Ice = {iceServers: []};
  private device?: Device;
  private splitReceive = false;
  private transports: Partial<Record<TransportSlot, types.Transport>> = {};
  private allocatedSlots = new Set<TransportSlot>();
  private repairBudgets = new Map<TransportSlot, RepairBudget>();

  constructor(private readonly adapters: Adapters) {}

  private now() { return this.adapters.now?.() ?? Date.now(); }
  private maxReplacements() { return this.adapters.maxReplacementsPerWindow ?? 3; }
  private windowMs() { return this.adapters.replacementWindowMs ?? 10 * 60_000; }
  private baseCooldownMs() { return this.adapters.baseReplacementCooldownMs ?? 30_000; }

  private budgetFor(slot: TransportSlot): RepairBudget {
    let state = this.repairBudgets.get(slot);
    if (!state) {
      state = {blocked: false, history: [], lastAt: 0, consecutive: 0};
      this.repairBudgets.set(slot, state);
    }
    const cutoff = this.now() - this.windowMs();
    while (state.history.length && (state.history[0] ?? Infinity) < cutoff) state.history.shift();
    if (!state.history.length && !state.blocked) state.consecutive = 0;
    return state;
  }

  private cooldownMs(state: RepairBudget): number {
    if (state.consecutive <= 0) return 0;
    return Math.min(this.windowMs(), this.baseCooldownMs() * 2 ** (state.consecutive - 1));
  }

  get send() { return this.transports.send; }
  get rtpCapabilities() { return this.device?.rtpCapabilities; }
  get sendRtpCapabilities() { return this.device?.sendRtpCapabilities; }

  all() { return [this.transports.send, this.transports.recv, this.transports['recv-audio']] as const; }
  receiveSlot(kind?: string): 'recv' | 'recv-audio' { return this.splitReceive && kind === 'audio' ? 'recv-audio' : 'recv'; }
  canRoute(kind?: string) { return !this.splitReceive || Boolean(kind); }
  receive(kind?: string) { return this.transports[this.receiveSlot(kind)]; }

  private neededSlots(needSend: boolean, needRecv: boolean): TransportSlot[] {
    const slots: TransportSlot[] = [];
    if (needSend) slots.push('send');
    if (needRecv) slots.push(...(this.splitReceive ? ['recv' as const, 'recv-audio' as const] : ['recv' as const]));
    return slots;
  }

  private async loadAndPreload(profile: Profile, earlySlots: TransportSlot[], generation: number) {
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
    return earlyOptions;
  }

  private earlySlots(profile: Profile, needSend: boolean, needRecv: boolean): TransportSlot[] {
    const eager = profile.transports;
    const slots: TransportSlot[] = [];
    if (needSend && !eager?.send) slots.push('send');
    if (needRecv && !eager?.recv && profile.separateReceiveKinds !== true) slots.push('recv');
    return slots;
  }

  async prepare(profile: Profile, actions: ReadonlySet<string>, ice: Ice, generation: number) {
    this.ice = ice;
    if (!actions.size) return;
    const needSend = canPublish(actions);
    const needRecv = actions.has('subscribe');
    const earlyOptions = await this.loadAndPreload(profile, this.earlySlots(profile, needSend, needRecv), generation);

    const toAllocate: TransportSlot[] = [];
    for (const slot of this.neededSlots(needSend, needRecv)) {
      const preloaded = profile.transports?.[slot] ?? earlyOptions.get(slot);
      if (preloaded) this.attach(slot, preloaded, ice);
      else toAllocate.push(slot);
    }
    if (toAllocate.length) await Promise.all(toAllocate.map(slot => this.allocate(slot, generation, 'join', ice)));
    this.checkSetup(generation);
    for (const transport of this.all()) if (transport) this.wire(transport, transport.direction, generation, true);
  }

  async expand(profile: Profile, actions: ReadonlySet<string>, generation: number, receiveAdded: () => Promise<void>) {
    if (!this.send && canPublish(actions)) {
      if (!this.device) await this.load(profile, generation, 'active');
      await this.allocate('send', generation, 'active');
    }
    if (this.transports.recv || !actions.has('subscribe') || !this.adapters.isCurrent(generation)) return;
    if (!this.device) await this.load(profile, generation, 'active');
    if (!(await this.allocate('recv', generation, 'active'))) return;
    if (this.splitReceive && !this.transports['recv-audio']) await this.allocate('recv-audio', generation, 'active');
    if (this.adapters.isCurrent(generation)) await receiveAdded();
  }

  canReplace(slot: TransportSlot): boolean {
    if (!this.transports[slot] || !this.device) return false;
    return this.canConsumeBudget(this.budgetFor(slot), this.now());
  }

  private canConsumeBudget(state: RepairBudget, now: number): boolean {
    if (state.blocked && now - state.lastAt < this.cooldownMs(state)) return false;
    if (state.history.length >= this.maxReplacements()) return false;
    return state.lastAt <= 0 || now - state.lastAt >= this.cooldownMs(state);
  }

  markHealthy(slot: TransportSlot): void {
    const state = this.budgetFor(slot);
    if (state.blocked && this.now() - state.lastAt >= this.cooldownMs(state)) state.blocked = false;
  }

  async replace(slot: TransportSlot, generation: number, releaseMedia: (retired: types.Transport) => boolean | void) {
    if (!this.adapters.isCurrent(generation) || !this.device) return undefined;
    const old = this.transports[slot];
    if (!old && !this.allocatedSlots.has(slot)) return undefined;
    const state = this.budgetFor(slot);
    const now = this.now();
    if (state.blocked) {
      if (now - state.lastAt < this.cooldownMs(state)) return undefined;
      state.blocked = false;
    }
    if (!this.canConsumeBudget(state, now)) return undefined;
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

  private ensureCurrent(generation: number, operation: 'join' | 'active'): boolean {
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
    const device = this.device;
    if (!device) throw this.adapters.obsoleteSetup();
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
    if (!this.ensureCurrent(generation, operation)) return undefined;
    const options = await this.requestTransportOptions(slot, this.splitReceive);
    if (!this.ensureCurrent(generation, operation)) {
      await this.adapters.request('closeTransport', {transportId: options.id});
      return undefined;
    }
    const transport = this.attach(slot, options, ice);
    if (operation === 'active') this.wire(transport, slot, generation, false);
    return transport;
  }

  private async produceWithRetry(transport: types.Transport, payload: ProducePayload, generation: number): Promise<{id: string}> {
    const sleep = this.adapters.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const deadline = this.now() + (this.adapters.produceRetryDeadlineMs ?? 3500);
    const retryBaseMs = this.adapters.produceRetryBaseMs ?? 250;
    const isClosed = (t: types.Transport) => t.closed;
    for (let attempt = 0; ; attempt++) {
      try {
        const reply = await this.adapters.request('produce', payload);
        // SAFETY: Server produce RPC returns the created producer id object.
        return reply as {id: string};
      } catch (error) {
        const remaining = deadline - this.now();
        const retryable = remaining > 50 && !isClosed(transport) && this.adapters.isCurrent(generation) && errorCodeOf(error) === 'metering_unavailable';
        if (!retryable) throw error instanceof Error ? error : new Error(String(error));
        const waitMs = Math.min(Math.round(Math.min(1000, retryBaseMs * 2 ** attempt) * (0.8 + Math.random() * 0.4)), remaining);
        await sleep(waitMs);
        if (isClosed(transport) || !this.adapters.isCurrent(generation)) throw new Error('Obsolete transport');
      }
    }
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
    if (transport.direction !== 'send') return;
    transport.on('produce', ({kind, rtpParameters, appData}, ok, fail) => {
      if (!isCurrent(generation)) return fail(new Error('Obsolete transport'));
      const payload: ProducePayload = {transportId: id, kind, rtpParameters, source: appData.source};
      if (appData.paused === true) payload.paused = true;
      if (typeof appData.replaces === 'string') payload.replaces = appData.replaces;
      void this.produceWithRetry(transport, payload, generation).then(ok, fail);
    });
  }
}
