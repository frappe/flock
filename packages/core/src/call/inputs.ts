import type { Call as Engine } from '../engine.js';
import { cancelled, toCallError, type CallError } from './errors.js';
import { sameShape, type Writable } from './store.js';
import type { LocalInputState, MediaProcessor } from './types.js';

export type Phase = 'local' | 'live' | 'paused';

export interface InputHost {
  readonly engine: Engine;
  phase(): Phase;
  nextPhase(): Promise<void>;
  changed(): void;
}

export class LocalInput {
  private wanted = false;
  private silenced = false;
  private token = 0;
  private running?: Promise<void>;
  private error?: CallError;
  private chosenDevice?: string;
  private last: LocalInputState = Object.freeze({ enabled: false, pending: false });

  constructor(private readonly source: 'mic' | 'camera', private readonly host: InputHost) {}

  get muted(): boolean { return this.silenced || !this.state().enabled; }

  state(): LocalInputState {
    const track = this.track(), paused = this.host.phase() === 'paused';
    const next: Writable<LocalInputState> = {
      enabled: this.wanted && (track !== undefined || paused),
      pending: this.wanted && (this.running !== undefined || paused),
    };
    const deviceId = track?.getSettings().deviceId ?? this.chosenDevice;
    if (track && this.wanted) next.track = track;
    if (deviceId) next.deviceId = deviceId;
    if (this.error) next.error = this.error;
    if (!sameShape(this.last, next)) this.last = Object.freeze(next);
    return this.last;
  }

  enable(): Promise<void> {
    this.wanted = true;
    return this.running ?? this.start();
  }

  async disable(): Promise<void> {
    this.release();
    await this.host.engine.unpublish(this.source);
  }

  release(): void {
    this.token++;
    this.wanted = this.silenced = false;
    this.running = this.error = undefined;
    this.host.changed();
  }

  wake(): void {
    if (this.wanted && !this.running) this.start().catch(() => {});
  }

  dropUnlessLive(): void {
    if (this.wanted && !this.track()) this.release();
  }

  async mute(): Promise<void> {
    if (!this.wanted) return;
    this.silenced = true;
    this.host.changed();
    await this.host.engine.setMuted(this.source, true);
  }

  async unmute(): Promise<void> {
    this.silenced = false;
    this.host.changed();
    await this.host.engine.setMuted(this.source, false);
    if (!this.state().enabled) await this.enable();
  }

  async setDevice(deviceId: string): Promise<void> {
    await this.running?.catch(() => {});
    const { engine } = this.host, phase = this.host.phase();
    if (!this.track() || phase === 'paused') await engine.rememberDevice(this.source, deviceId);
    else if (phase === 'live') await engine.replaceInput(this.source, deviceId);
    else await engine.preview(this.source, deviceId);
    this.chosenDevice = deviceId;
    this.host.changed();
  }

  async replaceMissingDevice(available: ReadonlySet<string>): Promise<void> {
    const deviceId = this.track()?.getSettings().deviceId;
    if (!deviceId || available.has(deviceId) || this.host.phase() === 'paused') return;
    if (this.host.phase() === 'live') await this.host.engine.replaceInput(this.source, '');
    else await this.host.engine.preview(this.source, '');
  }

  setProcessor(processor: MediaProcessor | null): Promise<void> {
    return this.host.engine.setProcessor(this.source, processor ?? undefined);
  }

  private track(): MediaStreamTrack | undefined { return this.host.engine.localTracks()[this.source]; }

  private start(): Promise<void> {
    const token = ++this.token;
    this.error = undefined;
    const work = this.open(token).catch((cause: unknown) => {
      if (token !== this.token) throw cancelled('The device was turned off or the call ended');
      this.wanted = false;
      this.error = toCallError(cause, 'device');
      throw this.error;
    }).finally(() => {
      if (this.running === work) this.running = undefined;
      this.host.changed();
    });
    this.running = work;
    this.host.changed();
    return work;
  }

  private async open(token: number): Promise<void> {
    for (;;) {
      const phase = this.host.phase();
      try {
        await this.openIn(phase);
      } catch (error) {
        const interrupted = this.host.phase() !== phase || toCallError(error).code === 'cancelled';
        if (token !== this.token || !interrupted) throw error;
        continue;
      }
      if (token !== this.token) throw cancelled('Superseded');
      if (phase !== 'paused' && this.host.phase() === phase) return;
    }
  }

  private async openIn(phase: Phase): Promise<void> {
    const { engine } = this.host, { source } = this;
    if (phase === 'paused') return this.host.nextPhase();
    if (phase === 'local') {
      if (!this.track()) await engine.preview(source);
      return;
    }
    if (!this.track()) await engine.unpublish(source);
    if (engine.isMuted(source) !== this.silenced) await engine.setMuted(source, this.silenced);
    await engine.publish(source);
  }
}
