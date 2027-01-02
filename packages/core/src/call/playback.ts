import { attachTrack } from '../attach-track.js';
import { CallError, toCallError } from './errors.js';
import type { Participant, SpeakerState } from './types.js';

interface Output {
  readonly element: HTMLAudioElement;
  track: MediaStreamTrack;
  detach: () => void;
}

export class AudioPlayback {
  private readonly outputs = new Map<string, Output>();
  private readonly blocked = new Set<string>();
  private deviceId = '';
  private last?: SpeakerState;

  constructor(private readonly enabled: boolean, private readonly changed: () => void) {}

  state(): SpeakerState {
    const canSelect = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
    const blocked = this.blocked.size > 0, deviceId = this.deviceId || undefined;
    if (this.last?.canSelect !== canSelect || this.last.blocked !== blocked || this.last.deviceId !== deviceId)
      this.last = Object.freeze(deviceId ? { canSelect, blocked, deviceId } : { canSelect, blocked });
    return this.last;
  }

  sync(participants: readonly Participant[]): void {
    if (!this.enabled || typeof Audio === 'undefined') return;
    const wanted = new Map<string, MediaStreamTrack>();
    for (const { id, isLocal, mic } of participants) if (!isLocal && mic.track) wanted.set(id, mic.track);
    for (const [id, output] of this.outputs) {
      if (wanted.has(id)) continue;
      output.detach();
      this.outputs.delete(id);
      this.setBlocked(id, false);
    }
    for (const [id, track] of wanted) this.play(id, track);
  }

  async resume(): Promise<void> {
    const attempts = [...this.blocked].map(async id => {
      await this.outputs.get(id)?.element.play();
      this.setBlocked(id, false);
    });
    const failed = (await Promise.allSettled(attempts)).find(result => result.status === 'rejected');
    if (failed) throw toCallError(failed.reason, 'device');
  }

  async setDevice(deviceId: string): Promise<void> {
    if (!this.state().canSelect) throw new CallError('unsupported', 'This browser cannot choose a speaker');
    const elements = [...this.outputs.values()].map(output => output.element);
    const results = await Promise.allSettled(elements.map(element => element.setSinkId(deviceId)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) {
      await Promise.allSettled(elements.map(element => element.setSinkId(this.deviceId)));
      throw toCallError(failed.reason, 'device');
    }
    this.useDevice(deviceId);
  }

  useDevice(deviceId: string): void {
    this.deviceId = deviceId;
    this.changed();
  }

  private play(id: string, track: MediaStreamTrack): void {
    const current = this.outputs.get(id);
    if (current?.track === track) return;
    const element = current?.element ?? new Audio();
    if (!current && this.deviceId && this.state().canSelect) element.setSinkId(this.deviceId).catch(() => {});
    const detach = attachTrack(element, track, () => {}, blocked => this.setBlocked(id, blocked));
    this.outputs.set(id, { element, track, detach });
  }

  private setBlocked(id: string, blocked: boolean): void {
    if (this.blocked.has(id) === blocked) return;
    if (blocked) this.blocked.add(id); else this.blocked.delete(id);
    this.changed();
  }
}
