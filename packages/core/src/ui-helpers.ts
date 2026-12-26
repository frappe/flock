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

export const labels = (strings?: Partial<Strings>) => ({ ...defaultStrings, ...strings });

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
