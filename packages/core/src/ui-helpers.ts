import type { MeetingSnapshot, Participant } from "./session.js";

export interface Strings {
  controls: string;
  mic: string;
  camera: string;
  screen: string;
  leave: string;
  devices: string;
  refresh: string;
  local: string;
  participants: string;
  dismiss?: string;
  enablePlayback?: string;
  notice: (code: string, message: string) => string;
}

export const defaultStrings: Strings = {
  controls: "Meeting controls",
  mic: "Microphone",
  camera: "Camera",
  screen: "Screen share",
  leave: "Leave",
  devices: "Device chooser",
  refresh: "Refresh devices",
  local: "You",
  participants: "Participants",
  dismiss: "Dismiss",
  enablePlayback: "Enable playback",
  notice: (code, message) =>
    ({
      removed: "You were removed from the room.",
      banned: "You are banned from the room.",
      room_ended: "The room has ended.",
      authority_expired: "Your authorization has expired.",
      attachment_replaced: "Meeting moved to another device.",
    })[code] ?? message,
};

export function resolveStrings(strings?: Partial<Strings>): Strings {
  return { ...defaultStrings, ...strings };
}

export function isHost(snapshot: MeetingSnapshot): boolean {
  return snapshot.admission?.role === "host" || snapshot.admission?.role === "cohost";
}

export function isLocalConnection(snapshot: MeetingSnapshot, connection: string): boolean {
  return snapshot.participants.some((p) => p.local && p.connection === connection);
}

export function canLeaveMeeting(snapshot: MeetingSnapshot): boolean {
  return snapshot.state !== "idle" && !(snapshot.state === "closed" && snapshot.recovery !== "recovering");
}

export function deviceOptions(
  devices: readonly MediaDeviceInfo[],
  kind: MediaDeviceKind,
  fallbackPrefix: string,
  indexed: boolean,
): Array<{ id: string; label: string }> {
  const out: Array<{ id: string; label: string }> = [];
  for (const d of devices) {
    if (d.kind !== kind) continue;
    out.push({ id: d.deviceId, label: d.label || (indexed ? `${fallbackPrefix} ${out.length + 1}` : fallbackPrefix) });
  }
  return out;
}

export type DeviceStoreSnapshot = {
  readonly devices: readonly MediaDeviceInfo[];
  readonly loading: boolean;
  readonly error: Error | undefined;
};

export function createDeviceStore(listDevices: () => Promise<MediaDeviceInfo[]>) {
  let state: DeviceStoreSnapshot = { devices: [], loading: false, error: undefined };
  let seq = 0;
  let disposed = false;
  const listeners = new Set<() => void>();
  const emit = () => { for (const fn of listeners) fn(); };

  const refresh = async (): Promise<MediaDeviceInfo[]> => {
    const id = ++seq;
    state = { ...state, loading: true };
    emit();
    try {
      const list = await listDevices();
      if (!disposed && id === seq) {
        state = { devices: list, loading: false, error: undefined };
        emit();
      }
      return list;
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause));
      if (!disposed && id === seq) {
        state = { ...state, loading: false, error: err };
        emit();
      }
      throw err;
    }
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
    start(): () => void {
      disposed = false;
      void refresh().catch(() => {});
      const media: Partial<Pick<MediaDevices, "addEventListener" | "removeEventListener">> | undefined =
        typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
      const onChange = () => { void refresh().catch(() => {}); };
      media?.addEventListener?.("devicechange", onChange);
      return () => {
        disposed = true;
        media?.removeEventListener?.("devicechange", onChange);
      };
    },
  };
}

export function resolveParticipantTile(
  snapshot: MeetingSnapshot,
  participant: Participant,
  adaptiveEnabled: boolean,
) {
  const label = participant.name || participant.subject;
  const speaking = snapshot.activeSpeakers.some((sp) => sp.connection === participant.connection);
  const tracks = snapshot.remoteTracks.filter((t) => t.connection === participant.connection);
  const pubById = new Map(snapshot.publications.map((p) => [p.id, p]));
  const cameras = adaptiveEnabled
    ? snapshot.publications.filter(
        (p) => p.connection === participant.connection && p.kind === "video" && p.source !== "screen",
      )
    : [];
  const cameraIds = new Set(cameras.map((p) => p.id));
  const trackById = new Map(tracks.map((t) => [t.id, t.track]));
  return { label, speaking, tracks, pubById, cameras, cameraIds, trackById };
}
