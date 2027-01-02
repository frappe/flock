import type { CallErrorCode, CallSnapshot, EndReason, Participant } from "./call/types.js";

export interface Strings {
  controls: string;
  mute: string;
  unmute: string;
  cameraOn: string;
  cameraOff: string;
  shareScreen: string;
  stopSharing: string;
  captionsOn: string;
  captionsOff: string;
  captions: string;
  leave: string;
  you: string;
  muted: string;
  handRaised: string;
  screenOf: (name: string) => string;
  devices: string;
  microphone: string;
  camera: string;
  speaker: string;
  defaultDevice: string;
  people: string;
  chat: string;
  message: string;
  send: string;
  pin: string;
  unpin: string;
  pinnedMessage: string;
  raiseHand: string;
  lowerHand: string;
  reactions: string;
  polls: string;
  question: string;
  pollOptions: string;
  createPoll: string;
  closePoll: string;
  admit: string;
  admitAll: string;
  deny: string;
  waiting: string;
  waitingToJoin: string;
  reconnecting: string;
  resumeAudio: string;
  dismiss: string;
  ended: (reason: EndReason) => string;
  error: (code: CallErrorCode) => string;
}

const ENDED: Readonly<Record<EndReason, string>> = {
  left: "You left the call.",
  denied: "You were not let in.",
  removed: "You were removed from the call.",
  banned: "You are banned from this call.",
  room_ended: "The call has ended.",
  session_ended: "The call has ended.",
  moved_to_another_client: "The call continues in another tab or device.",
  access_expired: "Your access to this call has expired.",
  connection_lost: "The connection was lost.",
};

const ERRORS: Readonly<Record<CallErrorCode, string>> = {
  access_denied: "You cannot join this call.",
  access_expired: "Your access to this call has expired.",
  action_denied: "You are not allowed to do that.",
  banned: "You are banned from this call.",
  cancelled: "Cancelled.",
  capacity_reached: "The call is full or has reached a limit.",
  captions_encrypted: "Captions are not available in an encrypted call.",
  captions_unavailable: "Captions are not available right now.",
  client_closed: "The call continues in another tab or device.",
  connection_lost: "The connection was lost.",
  device_in_use: "Another app is using that device.",
  device_not_found: "No device was found.",
  invalid_request: "That did not work.",
  invalid_state: "That is not possible right now.",
  permission_denied: "The browser blocked access. Allow it in the site settings.",
  recording_busy: "A recording is already starting or stopping.",
  recording_encrypted: "An encrypted call cannot be recorded.",
  recording_storage_limit: "There is no storage left for recordings.",
  recording_unavailable: "Recording is not available right now.",
  relay_unavailable: "The media relay is not available right now.",
  room_ended: "The call has ended.",
  session_ended: "The call has ended.",
  timeout: "Flock took too long to answer. Try again.",
  unknown: "Something went wrong.",
  unsupported: "This browser does not support that.",
};

export const defaultStrings: Strings = Object.freeze({
  controls: "Call controls",
  mute: "Mute",
  unmute: "Unmute",
  cameraOn: "Start video",
  cameraOff: "Stop video",
  shareScreen: "Share screen",
  stopSharing: "Stop sharing",
  captionsOn: "Show captions",
  captionsOff: "Hide captions",
  captions: "Captions",
  leave: "Leave",
  you: "You",
  muted: "Muted",
  handRaised: "Hand raised",
  screenOf: (name: string) => `Screen: ${name}`,
  devices: "Devices",
  microphone: "Microphone",
  camera: "Camera",
  speaker: "Speaker",
  defaultDevice: "Default",
  people: "People",
  chat: "Chat",
  message: "Message",
  send: "Send",
  pin: "Pin",
  unpin: "Unpin",
  pinnedMessage: "Pinned message",
  raiseHand: "Raise hand",
  lowerHand: "Lower hand",
  reactions: "Reactions",
  polls: "Polls",
  question: "Question",
  pollOptions: "Options, one per line",
  createPoll: "Create poll",
  closePoll: "Close poll",
  admit: "Admit",
  admitAll: "Admit all",
  deny: "Deny",
  waiting: "Waiting to join",
  waitingToJoin: "Waiting for someone to let you in…",
  reconnecting: "Reconnecting…",
  resumeAudio: "Turn on sound",
  dismiss: "Dismiss",
  ended: (reason: EndReason) => ENDED[reason],
  error: (code: CallErrorCode) => ERRORS[code],
});

export const resolveStrings = (strings?: Partial<Strings>): Strings => ({ ...defaultStrings, ...strings });

export interface Notice {
  readonly role: "status" | "alert";
  readonly code: string;
  readonly text: string;
  readonly action?: "dismiss" | "resumeAudio";
}

export function noticesOf({ status, endReason, error, speaker }: CallSnapshot, strings: Strings): readonly Notice[] {
  const notices: Notice[] = [];
  if (status === "waiting") notices.push({ role: "status", code: "waiting", text: strings.waitingToJoin });
  if (status === "reconnecting") notices.push({ role: "status", code: "reconnecting", text: strings.reconnecting });
  if (speaker.blocked) notices.push({ role: "status", code: "audio_blocked", text: "", action: "resumeAudio" });
  if (endReason && endReason !== "left") notices.push({ role: "alert", code: endReason, text: strings.ended(endReason) });
  else if (error) notices.push({ role: "alert", code: error.code, text: strings.error(error.code), action: "dismiss" });
  return notices;
}

export const sameNotices = (previous: readonly Notice[], next: readonly Notice[]): boolean =>
  previous.length === next.length && previous.every((notice, index) => notice.code === next[index]?.code && notice.text === next[index].text);

export const initials = (name: string): string =>
  name.trim().split(/\s+/).slice(0, 2).map((word) => /^./u.exec(word)?.[0] ?? "").join("").toUpperCase();

export const localFirst = (participants: readonly Participant[]): readonly Participant[] =>
  [...participants].sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
