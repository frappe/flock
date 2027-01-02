import type {
  ActiveSpeaker, CaptionsState as EngineCaptions, ChatMessage as EngineMessage, DataEntry as EngineEntry, DailyState, Poll as EnginePoll,
  Reaction as EngineReaction, RemotePublication, RoomDataState as EngineData, SharedStageState, TranscriptionState,
} from '../engine.js';
import type { Participant as RosterEntry } from '../session.js';
import { sameShape, type Writable } from './store.js';
import type {
  CaptionsState, ChatMessage, DataChannel, DataEntry, Device, DeviceList, LocalInputState, Participant, ParticipantVideo, Permissions, Poll, Reaction,
  RecordingState, Role, RoomDataState, Source, StageState,
} from './types.js';

export type NameOf = (connection: string, userId: string) => string;

export interface RoomMedia {
  readonly roster: readonly RosterEntry[];
  readonly publications: readonly RemotePublication[];
  readonly tracks: ReadonlyMap<string, MediaStreamTrack>;
  readonly speakers: readonly ActiveSpeaker[];
  readonly hands: DailyState['hands'];
}
export interface LocalMedia {
  readonly connection: string | undefined;
  readonly mic: LocalInputState;
  readonly muted: boolean;
  readonly camera: LocalInputState;
  readonly screen: { readonly enabled: boolean; readonly track?: MediaStreamTrack };
}

const sender = (name: NameOf, connection: string, userId: string) => ({ participantId: connection, userId, name: name(connection, userId) });

function withTrack<State extends object>(state: State, track: MediaStreamTrack | undefined): State & { readonly track?: MediaStreamTrack } {
  return Object.freeze(track ? { ...state, track } : { ...state });
}

function remoteMedia(room: RoomMedia, connection: string) {
  const own = new Map<Source, RemotePublication>();
  for (const publication of room.publications)
    if (publication.connection === connection && publication.source) own.set(publication.source, publication);
  const video = (source: 'camera' | 'screen'): ParticipantVideo => {
    const publication = own.get(source), enabled = publication !== undefined && !publication.paused;
    return withTrack({ enabled }, enabled ? room.tracks.get(publication.id) : undefined);
  };
  const mic = own.get('mic');
  return { mic: withTrack({ muted: !mic || Boolean(mic.paused) }, mic && room.tracks.get(mic.id)), camera: video('camera'), screen: video('screen') };
}

function localMedia(local: LocalMedia) {
  return {
    mic: withTrack({ muted: local.muted }, local.mic.track),
    camera: withTrack({ enabled: local.camera.enabled }, local.camera.track),
    screen: withTrack({ enabled: local.screen.enabled }, local.screen.track),
  };
}

function shared(previous: Participant | undefined, next: Participant): Participant {
  if (!previous) return Object.freeze(next);
  const merged = {
    ...next,
    mic: sameShape(previous.mic, next.mic) ? previous.mic : next.mic,
    camera: sameShape(previous.camera, next.camera) ? previous.camera : next.camera,
    screen: sameShape(previous.screen, next.screen) ? previous.screen : next.screen,
  };
  return sameShape(previous, merged) ? previous : Object.freeze(merged);
}

export function buildParticipants(room: RoomMedia, local: LocalMedia, previous: readonly Participant[]): readonly Participant[] {
  const before = new Map(previous.map(participant => [participant.id, participant]));
  const speaking = new Set(room.speakers.map(speaker => speaker.connection));
  const raised = new Set(room.hands.map(hand => hand.connection));
  return Object.freeze(room.roster.map(({ connection, subject, name, role }) => {
    const isLocal = connection === local.connection;
    return shared(before.get(connection), {
      id: connection,
      userId: subject,
      name: name || subject,
      role: role ?? 'member',
      isLocal,
      isSpeaking: speaking.has(connection),
      handRaised: raised.has(connection),
      ...(isLocal ? localMedia(local) : remoteMedia(room, connection)),
    });
  }));
}

export const viewMessage = (name: NameOf, message: EngineMessage): ChatMessage =>
  Object.freeze({ ...sender(name, message.connection, message.subject), id: message.id, text: message.text, sentAt: message.time });

export const viewReaction = (name: NameOf, reaction: EngineReaction): Reaction =>
  Object.freeze({ ...sender(name, reaction.connection, reaction.subject), emoji: reaction.emoji, sentAt: reaction.time });

export const viewPoll = (name: NameOf, poll: EnginePoll): Poll => Object.freeze({
  ...sender(name, poll.connection, poll.subject),
  id: poll.id,
  question: poll.question,
  options: Object.freeze(poll.options.map((text, index) => Object.freeze({ text, votes: poll.tallies[index] ?? 0 }))),
  closed: poll.closed,
});

export function viewDaily(name: NameOf, daily: DailyState) {
  return {
    messages: Object.freeze(daily.messages.map(message => viewMessage(name, message))),
    pinned: daily.pinned ? viewMessage(name, daily.pinned) : undefined,
    hands: Object.freeze(daily.hands.map(hand => Object.freeze({ ...sender(name, hand.connection, hand.subject), raisedAt: hand.time }))),
    reactions: Object.freeze(daily.reactions.map(reaction => viewReaction(name, reaction))),
    polls: Object.freeze((daily.polls ?? []).map(poll => viewPoll(name, poll))),
  };
}

export function viewEntry(name: NameOf, entry: EngineEntry): DataEntry {
  const view: Writable<DataEntry> = {
    ...sender(name, entry.connection, entry.subject), id: entry.id, sequence: entry.sequence, sentAt: entry.time, value: entry.value,
  };
  if (entry.key !== undefined) view.key = entry.key;
  if (entry.target !== undefined) view.target = entry.target;
  return Object.freeze(view);
}

export function viewData(name: NameOf, data: EngineData): RoomDataState {
  return Object.freeze(Object.fromEntries(data.channels.map(({ channel, policy, entries }): [string, DataChannel] =>
    [channel, Object.freeze({ policy, entries: Object.freeze(entries.map(entry => viewEntry(name, entry))) })])));
}

const PROBLEMS = new Map<string, CaptionsState['problem']>([
  ['capacity', 'capacity'], ['overloaded', 'capacity'], ['unavailable', 'unavailable'], ['expired', 'unavailable'],
]);

export function viewCaptions(captions: EngineCaptions): CaptionsState {
  const lines = Object.freeze(captions.items.map(({ id, text, final, connection, subject, displayName }) =>
    Object.freeze({ id, text, isFinal: final, participantId: connection, userId: subject, name: displayName || subject })));
  const problems = new Set(Object.values(captions.sources).map(status => PROBLEMS.get(status)));
  const problem = problems.has('unavailable') ? 'unavailable' : problems.has('capacity') ? 'capacity' : undefined;
  return Object.freeze(problem ? { enabled: captions.enabled, lines, problem } : { enabled: captions.enabled, lines });
}

export function viewRecording(state: TranscriptionState | undefined): RecordingState | undefined {
  if (!state) return undefined;
  const output = (on: boolean, interrupted: boolean | undefined) => on ? (interrupted ? 'interrupted' : 'recording') : 'off';
  const view = {
    id: state.capture,
    active: state.state === 'capturing',
    startedAt: state.started_ms,
    maxDurationMs: state.max_ms,
    video: output(state.outputs?.video ?? false, state.video_interrupted),
    transcription: output(state.outputs?.transcription ?? true, state.transcription_interrupted),
  } as const;
  return Object.freeze(state.reason ? { ...view, stopReason: state.reason } : view);
}

export function viewStage(stage: SharedStageState | undefined, publications: readonly RemotePublication[]): StageState | undefined {
  if (!stage?.active) return undefined;
  const owners = new Map(publications.map(({ id, connection }) => [id, connection]));
  const participantIds = [...new Set(stage.members.flatMap(id => owners.get(id) ?? []))];
  const spotlightId = stage.spotlight === null ? undefined : owners.get(stage.spotlight);
  return Object.freeze(spotlightId === undefined ? { participantIds } : { participantIds, spotlightId });
}

export const permissionsOf = (actions: ReadonlySet<string>, role: Role | undefined): Permissions => {
  const host = role === 'host' || role === 'cohost';
  return Object.freeze({
    mic: actions.has('publish_audio'),
    camera: actions.has('publish_video') && actions.has('publish_screen'),
    screen: actions.has('publish_screen'),
    captions: actions.has('use_captions'),
    recordVideo: actions.has('capture_video'),
    transcribe: actions.has('capture_transcription'),
    lowerHands: host || actions.has('moderate_hands'),
    moderate: host,
    setRoles: role === 'host',
    readData: actions.has('read_data'),
    writeData: actions.has('send_data'),
    manageData: actions.has('manage_data'),
  });
};

export function viewDevices(devices: readonly MediaDeviceInfo[]): DeviceList {
  const list = (kind: MediaDeviceKind, fallback: string) => {
    const found: Device[] = [];
    for (const device of devices)
      if (device.kind === kind && device.deviceId) found.push(Object.freeze({ id: device.deviceId, label: device.label || `${fallback} ${found.length + 1}` }));
    return Object.freeze(found);
  };
  return Object.freeze({ mics: list('audioinput', 'Microphone'), cameras: list('videoinput', 'Camera'), speakers: list('audiooutput', 'Speaker') });
}
