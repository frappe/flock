import type { CallError } from './errors.js';

export type Unsubscribe = () => void;
export type Role = 'host' | 'cohost' | 'member' | 'guest';
export type CallStatus = 'idle' | 'joining' | 'waiting' | 'joined' | 'reconnecting' | 'ended';
export type EndReason =
  | 'left'
  | 'denied'
  | 'removed'
  | 'banned'
  | 'room_ended'
  | 'session_ended'
  | 'moved_to_another_client'
  | 'access_expired'
  | 'connection_lost';

export type CallErrorCode =
  | 'access_denied'
  | 'access_expired'
  | 'action_denied'
  | 'banned'
  | 'cancelled'
  | 'capacity_reached'
  | 'captions_encrypted'
  | 'captions_unavailable'
  | 'client_closed'
  | 'connection_lost'
  | 'device_in_use'
  | 'device_not_found'
  | 'invalid_request'
  | 'invalid_state'
  | 'permission_denied'
  | 'recording_busy'
  | 'recording_encrypted'
  | 'recording_storage_limit'
  | 'recording_unavailable'
  | 'relay_unavailable'
  | 'room_ended'
  | 'session_ended'
  | 'timeout'
  | 'unknown'
  | 'unsupported';

export interface JoinGrant {
  readonly token: string;
  readonly protocol: 1;
}

export interface GrantRequest {
  readonly reason: 'join' | 'renew' | 'reconnect';
  readonly clientId: string;
  readonly signal: AbortSignal;
}

export interface JoinOptions {
  getGrant: (request: GrantRequest) => Promise<JoinGrant>;
  mic?: boolean;
  camera?: boolean;
  resumeDevices?: boolean;
}

export interface CallOptions {
  clientId?: string;
  deviceStorage?: DeviceStorage;
  playAudio?: boolean;
  maxCameras?: number;
  pauseVideoWhenHidden?: boolean;
  relay?: 'auto' | 'udp' | 'tcp' | 'tls';
  videoCodec?: 'auto' | 'vp9' | 'av1' | 'h264' | 'vp8';
  audioPacketMs?: 20 | 40 | 60;
  requestTimeoutMs?: number;
  reconnectTimeoutMs?: number;
  onRtpSender?: (sender: RTCRtpSender, media: { source: Source }) => void;
  onRtpReceiver?: (receiver: RTCRtpReceiver, media: { participantId: string; source: Source }) => void;
}

export interface DeviceStorage {
  get(source: 'mic' | 'camera' | 'speaker'): string | undefined | Promise<string | undefined>;
  set(source: 'mic' | 'camera' | 'speaker', deviceId: string): void | Promise<void>;
}

export type Source = 'mic' | 'camera' | 'screen';
export type VideoSource = 'camera' | 'screen';
export const ME: unique symbol = Symbol('me');

export interface ParticipantMic {
  readonly muted: boolean;
  readonly track?: MediaStreamTrack;
}
export interface ParticipantVideo {
  readonly enabled: boolean;
  readonly track?: MediaStreamTrack;
}
export interface Participant {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
  readonly isLocal: boolean;
  readonly isSpeaking: boolean;
  readonly handRaised: boolean;
  readonly mic: ParticipantMic;
  readonly camera: ParticipantVideo;
  readonly screen: ParticipantVideo;
}

export interface LocalInputState {
  readonly enabled: boolean;
  readonly pending: boolean;
  readonly track?: MediaStreamTrack;
  readonly deviceId?: string;
  readonly error?: CallError;
}
export interface MicState extends LocalInputState {
  readonly muted: boolean;
}
export type CameraState = LocalInputState;
export type ScreenState = Omit<LocalInputState, 'deviceId'>;
export interface SpeakerState {
  readonly deviceId?: string;
  readonly canSelect: boolean;
  readonly blocked: boolean;
}

export interface MediaProcessorContext {
  readonly onError: (cause: unknown) => void;
}
export interface ProcessedTrack {
  track: MediaStreamTrack;
  dispose?: () => void;
}
export type MediaProcessor = (
  raw: MediaStreamTrack,
  context: MediaProcessorContext,
) => ProcessedTrack | Promise<ProcessedTrack>;

export interface InputActions {
  readonly enable: () => Promise<void>;
  readonly disable: () => Promise<void>;
  readonly setDevice: (deviceId: string) => Promise<void>;
  readonly setProcessor: (processor: MediaProcessor | null) => Promise<void>;
}
export interface MicActions extends InputActions {
  readonly mute: () => Promise<void>;
  readonly unmute: () => Promise<void>;
  readonly toggleMute: () => Promise<void>;
}
export interface CameraActions extends InputActions {
  readonly toggle: () => Promise<void>;
}
export interface ScreenActions {
  readonly start: (options?: { optimizeFor?: 'text' | 'motion' }) => Promise<void>;
  readonly stop: () => Promise<void>;
}
export interface SpeakerActions {
  readonly setDevice: (deviceId: string) => Promise<void>;
  readonly resume: () => Promise<void>;
}

export interface Device {
  readonly id: string;
  readonly label: string;
}
export interface DeviceList {
  readonly mics: readonly Device[];
  readonly cameras: readonly Device[];
  readonly speakers: readonly Device[];
}
export interface DeviceActions {
  readonly refresh: () => Promise<DeviceList>;
}

interface Sender {
  readonly participantId: string;
  readonly userId: string;
  readonly name: string;
}
export interface ChatMessage extends Sender {
  readonly id: string;
  readonly text: string;
  readonly sentAt: number;
}
export interface ChatState {
  readonly messages: readonly ChatMessage[];
  readonly pinned?: ChatMessage;
  readonly unreadCount: number;
}
export interface ChatActions {
  readonly send: (text: string) => Promise<ChatMessage>;
  readonly pin: (messageId: string) => Promise<void>;
  readonly unpin: () => Promise<void>;
  readonly markRead: () => void;
}

export interface RaisedHand extends Sender {
  readonly raisedAt: number;
}
export interface HandActions {
  readonly raise: () => Promise<void>;
  readonly lower: (participantId?: string) => Promise<void>;
}

export type ReactionEmoji = '👍' | '👏' | '❤️' | '😂' | '🎉';
export interface Reaction extends Sender {
  readonly emoji: ReactionEmoji;
  readonly sentAt: number;
}
export interface ReactionActions {
  readonly send: (emoji: ReactionEmoji) => Promise<void>;
}

export interface Poll extends Sender {
  readonly id: string;
  readonly question: string;
  readonly options: readonly { readonly text: string; readonly votes: number }[];
  readonly closed: boolean;
}
export interface PollActions {
  readonly create: (poll: { question: string; options: readonly string[] }) => Promise<Poll>;
  readonly vote: (pollId: string, optionIndex: number) => Promise<void>;
  readonly close: (pollId: string) => Promise<void>;
}

export interface LobbyEntry {
  readonly id: string;
  readonly revision: string;
  readonly userId: string;
  readonly name: string;
  readonly role: Role;
}
export interface LobbyActions {
  readonly admit: (entries: LobbyEntry | readonly LobbyEntry[]) => Promise<void>;
  readonly admitAll: () => Promise<void>;
  readonly deny: (entries: LobbyEntry | readonly LobbyEntry[]) => Promise<void>;
}
export interface ModerationActions {
  readonly remove: (userId: string) => Promise<void>;
  readonly ban: (userId: string) => Promise<void>;
  readonly setRole: (userId: string, role: 'member' | 'cohost') => Promise<void>;
}

export interface CaptionLine extends Sender {
  readonly id: string;
  readonly text: string;
  readonly isFinal: boolean;
}
export interface CaptionsState {
  readonly enabled: boolean;
  readonly lines: readonly CaptionLine[];
  readonly problem?: 'capacity' | 'unavailable';
}
export interface CaptionsActions {
  readonly enable: () => Promise<void>;
  readonly disable: () => Promise<void>;
}

export interface RecordingState {
  readonly id: string;
  readonly active: boolean;
  readonly startedAt: number;
  readonly maxDurationMs: number;
  readonly video: 'off' | 'recording' | 'interrupted';
  readonly transcription: 'off' | 'recording' | 'interrupted';
  readonly stopReason?: string;
}
export interface RecordingActions {
  readonly start: (outputs: { video: boolean; transcription: boolean }) => Promise<void>;
  readonly stop: () => Promise<void>;
}

export interface StageState {
  readonly participantIds: readonly string[];
  readonly spotlightId?: string;
}
export interface VideoActions {
  readonly attach: (element: HTMLVideoElement, participantId: string | typeof ME, source?: VideoSource) => Unsubscribe;
  readonly pin: (participantId: string) => Promise<void>;
  readonly unpin: (participantId: string) => Promise<void>;
}

export interface ConnectionState {
  readonly quality: 'unknown' | 'poor' | 'fair' | 'good' | 'excellent';
  readonly isRestoringMedia: boolean;
}

export interface Permissions {
  readonly mic: boolean;
  readonly camera: boolean;
  readonly screen: boolean;
  readonly captions: boolean;
  readonly recordVideo: boolean;
  readonly transcribe: boolean;
  readonly lowerHands: boolean;
  readonly moderate: boolean;
  readonly setRoles: boolean;
  readonly readData: boolean;
  readonly writeData: boolean;
  readonly manageData: boolean;
}

export interface CallSnapshot {
  readonly status: CallStatus;
  readonly endReason?: EndReason;
  readonly error?: CallError;
  readonly role?: Role;
  readonly can: Permissions;
  readonly localParticipant?: Participant;
  readonly participants: readonly Participant[];
  readonly participantCount: number;
  readonly activeSpeakerIds: readonly string[];
  readonly stage?: StageState;
  readonly pinnedIds: readonly string[];
  readonly mic: MicState;
  readonly camera: CameraState;
  readonly screen: ScreenState;
  readonly speaker: SpeakerState;
  readonly devices: DeviceList;
  readonly chat: ChatState;
  readonly hands: readonly RaisedHand[];
  readonly reactions: readonly Reaction[];
  readonly polls: readonly Poll[];
  readonly lobby: readonly LobbyEntry[];
  readonly captions: CaptionsState;
  readonly recording?: RecordingState;
  readonly data: RoomDataState;
  readonly connection: ConnectionState;
}

export type DataValue = null | boolean | number | string | readonly DataValue[] | { readonly [key: string]: DataValue };
export interface DataPolicy {
  readonly mode: 'append' | 'state';
  readonly write: 'all' | 'host' | 'self';
  readonly history?: number;
  readonly maxLength?: number;
  readonly values?: readonly DataValue[];
  readonly once?: boolean;
  readonly guestWrite?: boolean;
  readonly presence?: boolean;
  readonly closed?: boolean;
}
export interface DataEntry extends Sender {
  readonly id: string;
  readonly sequence: number;
  readonly sentAt: number;
  readonly key?: string;
  readonly value: DataValue;
  readonly target?: string;
}
export interface DataChannel {
  readonly policy: DataPolicy;
  readonly entries: readonly DataEntry[];
}
export type RoomDataState = Readonly<Partial<Record<string, DataChannel>>>;
export interface DataActions {
  readonly load: () => Promise<void>;
  readonly configure: (channel: string, policy: DataPolicy) => Promise<void>;
  readonly write: (channel: string, value: DataValue, options?: { key?: string; target?: string }) => Promise<DataEntry>;
  readonly remove: (channel: string, key: string) => Promise<void>;
}

export interface CallEvents {
  statusChanged: { readonly status: CallStatus; readonly previous: CallStatus };
  ended: { readonly reason: EndReason; readonly error?: CallError };
  error: { readonly error: CallError };
  participantJoined: { readonly participant: Participant };
  participantLeft: { readonly participant: Participant };
  chatMessage: { readonly message: ChatMessage };
  reaction: { readonly reaction: Reaction };
  processorFailed: { readonly source: 'mic' | 'camera'; readonly cause: unknown };
}

export interface MediaHealth {
  readonly participantId: string;
  readonly source: Source;
  readonly state: 'checking' | 'unknown' | 'healthy' | 'degraded' | 'recovering' | 'exhausted';
  readonly attempts: number;
}
export interface InboundStats {
  readonly participantId: string;
  readonly source: Source;
  readonly paused: boolean;
  readonly packetsReceived: number;
  readonly bytesReceived: number;
  readonly framesDecoded?: number;
  readonly totalAudioEnergy?: number;
}
export interface DiagnosticsActions {
  readonly health: () => readonly MediaHealth[];
  readonly inboundStats: () => Promise<readonly InboundStats[]>;
  readonly createReport: () => Promise<string>;
}

export interface Publication {
  readonly id: string;
  readonly participantId: string;
  readonly source: Source;
  readonly paused: boolean;
}
export interface LayerDemand {
  readonly publicationId: string;
  readonly spatialLayer: number;
  readonly temporalLayer: number;
}
export interface AdvancedActions {
  readonly preload: (rtpCapabilities?: unknown) => Promise<void>;
  readonly renew: () => Promise<void>;
  readonly restartIce: () => Promise<void>;
  readonly publications: () => readonly Publication[];
  readonly setLayerDemand: (demand: { visible: readonly LayerDemand[]; pinned?: readonly LayerDemand[] } | null) => Promise<void>;
}
