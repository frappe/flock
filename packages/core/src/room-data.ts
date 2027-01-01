export type DataValue = null | boolean | number | string | DataValue[] | {[key: string]: DataValue};
export type DataPolicy = {
  mode: 'append' | 'state';
  write: 'all' | 'host' | 'self';
  history?: number;
  maxLength?: number;
  values?: DataValue[];
  once?: boolean;
  guestWrite?: boolean;
  presence?: boolean;
  closed?: boolean;
};
export type DataEntry = {
  sequence: number;
  id: string;
  time: number;
  subject: string;
  connection: string;
  channel: string;
  key?: string;
  value: DataValue;
  clientId?: string;
  target?: string;
};
export type DataWrite = {channel: string; value: DataValue; key?: string; clientId?: string; target?: string; remove?: boolean};
export type RoomDataState = {sequence: number; channels: {channel: string; policy: DataPolicy; entries: DataEntry[]}[]};
export type DataDelta = {
  sequence: number;
  entry?: DataEntry;
  policy?: {channel: string; value: DataPolicy};
  deleted?: {channel: string; key: string};
};

function applyDelta(state: RoomDataState, delta: DataDelta): void {
  if (delta.sequence <= state.sequence) return;
  if (delta.sequence !== state.sequence + 1) throw Object.assign(new Error('Room data cursor gap'), {code: 'data_reset'});
  if (delta.policy) {
    const {channel, value} = delta.policy;
    const old = state.channels.find(c => c.channel === channel);
    if (old) {
      old.policy = value;
      old.entries = old.entries.slice(-(old.policy.history ?? 200));
    } else {
      state.channels.push({channel, policy: value, entries: []});
    }
  }
  if (delta.entry) {
    const e = delta.entry;
    const ch = state.channels.find(c => c.channel === e.channel);
    if (ch) {
      if (e.key !== undefined) ch.entries = ch.entries.filter(row => row.key !== e.key);
      ch.entries.push(e);
      ch.entries = ch.entries.slice(-(ch.policy.history ?? 200));
    }
  }
  if (delta.deleted) {
    const {channel, key} = delta.deleted;
    const ch = state.channels.find(c => c.channel === channel);
    if (ch) ch.entries = ch.entries.filter(e => e.key !== key);
  }
  state.sequence = delta.sequence;
}

export class RoomDataClient {
  state: RoomDataState = {sequence: 0, channels: []};
  onChange?: (state: RoomDataState) => void;
  private pending?: Promise<void>;
  private dirty = false;
  private generation = 0;
  private initialized = false;

  constructor(private request: (method: string, data?: unknown) => Promise<unknown>) {}

  reset(): void {
    this.generation++;
    this.initialized = false;
    this.pending = undefined;
    this.state = {sequence: 0, channels: []};
    this.onChange?.(this.state);
  }

  async configure(channel: string, policy: DataPolicy): Promise<DataDelta> {
    const result = await this.request('roomDataConfigure', {channel, policy});
    await this.sync().catch(() => {});
    // SAFETY: Server roomDataConfigure RPC returns a DataDelta payload.
    return result as DataDelta;
  }

  async write(write: DataWrite): Promise<DataEntry> {
    const result = await this.request('roomDataWrite', write);
    await this.sync().catch(() => {});
    // SAFETY: Server roomDataWrite RPC returns a DataEntry payload.
    return result as DataEntry;
  }

  private async replayAll(generation: number): Promise<boolean> {
    let more = true;
    while (more) {
      const rawPage = await this.request('roomDataReplay', {sequence: this.state.sequence});
      if (generation !== this.generation) return false;
      // SAFETY: Server roomDataReplay RPC returns deltas and pagination cursor.
      const page = rawPage as {deltas: DataDelta[]; more: boolean};
      const next = structuredClone(this.state);
      for (const delta of page.deltas) applyDelta(next, delta);
      this.state = next;
      more = page.more;
    }
    return true;
  }

  sync(): Promise<void> {
    this.dirty = true;
    if (this.pending) return this.pending;
    const generation = this.generation;
    const run = async () => {
      do {
        this.dirty = false;
        if (!this.initialized) {
          const snapshot = await this.request('roomDataSnapshot');
          if (generation !== this.generation) return;
          // SAFETY: Server roomDataSnapshot RPC returns a RoomDataState snapshot.
          this.state = snapshot as RoomDataState;
          this.initialized = true;
        }
        try {
          if (!(await this.replayAll(generation))) return;
        } catch (error) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
          if (code !== 'data_reset') throw error;
          this.initialized = false;
          this.dirty = true;
          continue;
        }
        this.onChange?.(structuredClone(this.state));
      } while (this.dirty && generation === this.generation);
    };
    const promise = run();
    this.pending = promise;
    void promise.finally(() => { if (this.pending === promise) this.pending = undefined; }).catch(() => {});
    return promise;
  }
}
