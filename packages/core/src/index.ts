import {PendingActions} from './pending-actions.js';
export type CaptureOutputs={video:boolean;transcription:boolean};
export type TranscriptionState={outputs?:CaptureOutputs;transcription_interrupted?:boolean;video_interrupted?:boolean;capture:string;state:'capturing'|'stopped';started_ms:number;max_ms:number;reason?:string};
import {applyCaptionEvent,CAPTIONS_OFF,type CaptionEvent,type CaptionsState} from './captions.js';
export type {Caption,CaptionEvent,CaptionStatus,CaptionsState} from './captions.js';
import {RoomDataClient} from "./room-data.js";
import {SDK_VERSION} from "./version.js";
export * from "./room-data.js";
import type { Device, types } from "mediasoup-client";
import {TransportLifecycle, type TransportSlot} from "./transport-lifecycle.js";
import {renewMedia, type MediaRenewalReply} from "./renewal.js";
import {MediaHealth, selectCandidatePair, sourceCounters, type ConnectionQualitySnapshot, type Evidence, type SenderRepair, type ReceiverRepair, type ProducerEvidence, type StatsRow} from "./media-health.js";
export {computeConnectionQuality, type ConnectionQuality, type ConnectionQualitySnapshot} from "./media-health.js";
import {HealthEvidence, type HealthReply} from "./health-evidence.js";
import {fingerprintText} from "./caps-fingerprint.js";
import {markSuccessor} from "./successors.js";
import {probeUplink} from "./uplink-probe.js";
import {adaptScreenRate} from "./screen-rate.js";
import {unrefTimer} from "./timers.js";
import {VIDEO_CODEC_PREFERENCES, applyVideoSenderDemand, isChromium, producerVideoMimeType, receivableCapabilities, selectVideoPublishPlan, type VideoCodecPreference} from "./video-codecs.js";
export type {VideoCodecPreference} from "./video-codecs.js";
class CodedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export class AuthorizationError extends CodedError {
  override name: string = "AuthorizationError";
}
export class FinchError extends CodedError {
  override name: string = "FinchError";
}
export type ActiveSpeaker = { readonly connection: string; readonly producerId: string };
export type MediaHealthState = "checking" | "unknown" | "healthy" | "degraded" | "recovering" | "exhausted";
export type State = "idle" | "connected" | "joined" | "closed";
type CameraSelection = {visible: LayerDemand[]; pins?: LayerDemand[]};
type InitialDemand = CameraSelection & {revision: number};
export type LayerDemand={producerId:string;spatialLayer:number;temporalLayer:number};
export const DEFAULT_VISIBLE_CAMERA_LIMIT=16;
const NOBODY_WATCHING=-1;
const SENDER_RETRY_MS=[250,1000,4000,10000];
export type Source = "camera" | "mic" | "screen";
export interface RemotePublication {readonly id:string;readonly kind:'audio'|'video';readonly connection?:string;readonly source?:Source;readonly paused?:boolean;}
export type SharedStageState={readonly active:boolean;readonly version:number;readonly epoch:number;readonly members:readonly string[];readonly spotlight:string|null;};
const SCREEN_OVERLAP_MS = 2_000;
const SUCCESSOR_SOON_MS = 5_000;
const SUCCESSOR_FADE_MS = 500;
const SCREEN_SWITCH_RETRIES = 4;
const closureCodes = new Map<string, string>([
  ['remove_participant', 'removed'],
  ['ban_subject', 'banned'],
  ['end_room', 'room_ended'],
  ['end_session', 'session_ended'],
  ['grant_expired', 'authority_expired'],
  ['lease_expired', 'authority_expired'],
  ['authority_expired', 'authority_expired'],
  ['attachment_replaced', 'attachment_replaced'],
  ['replacement_unavailable', 'replacement_unavailable'],
]);
function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string'
    ? error.name
    : undefined;
}
const EMPTY_LIST: readonly never[] = Object.freeze([]);
const stopLive = (track?: MediaStreamTrack | null) => { if (track && track.readyState !== "ended") track.stop(); };
const RENEWAL_GRANT_TIMEOUT_MS = 15_000;
const EMPTY_DAILY: DailyState = Object.freeze({messages:EMPTY_LIST,hands:EMPTY_LIST,reactions:EMPTY_LIST,polls:EMPTY_LIST,pinned:null});
const REPORT_STAT_TYPES = ['inbound-rtp','outbound-rtp','remote-inbound-rtp'];
const REPORT_STAT_FIELDS = ['packetsLost','packetsReceived','packetsSent','jitter','roundTripTime','freezeCount','totalFreezesDuration','framesDecoded','framesEncoded'] as const;
function extractReportStats(rows: StatsRow[]) {
  const out: {kind: 'audio' | 'video'; values: Record<string, number>}[] = [];
  for (const r of rows) {
    if (r.type === undefined || !REPORT_STAT_TYPES.includes(r.type)) continue;
    const values: Record<string, number> = {};
    for (const key of REPORT_STAT_FIELDS) {
      const value = r[key];
      if (typeof value === 'number' && Number.isFinite(value)) values[key] = value;
    }
    out.push({kind: r.kind === 'audio' ? 'audio' : 'video', values});
    if (out.length === 4) break;
  }
  return out;
}
const authCodes = new Set([
  "invalid_grant",
  "invalid_credentials",
  "grant_expired",
  "scope_mismatch",
  "grant_replayed",
  "not_joined",
  "identity_in_use",
  "action_denied",
  "authority_expired",
  "replacement_unavailable",
  "subject_banned",
  "room_ended",
  "session_ended",
  "session_required",
  "project_room_limit",
  "project_connection_limit",
  "project_turn_limit",
  "project_budget_exceeded",
]);
export type SessionIdentity = Readonly<{session:string;incarnation:number}>;
export type JoinGrant = Readonly<{token:string;project:string;room:string;lobbyProtocol?:1;admission?:AdmissionState;signaling_url?:string}> & SessionIdentity;
export type ChatMessage=Readonly<{id:string;connection:string;subject:string;time:number;text:string}>;
export type RaisedHand=Readonly<{subject:string;endpoint:string;connection:string;time:number;order:number}>;
export type ReactionEmoji='👍'|'👏'|'❤️'|'😂'|'🎉';
export type Reaction=Readonly<{connection:string;subject:string;emoji:ReactionEmoji;time:number;expiresAt:number}>;
export type Poll=Readonly<{id:string;question:string;options:readonly string[];tallies:readonly number[];subject:string;connection:string;time:number;closed:boolean}>;
export type DailyState=Readonly<{polls?:readonly Poll[];pinned?:ChatMessage|null;messages:readonly ChatMessage[];hands:readonly RaisedHand[];reactions:readonly Reaction[]}>;
export const REACTION_EMOJI:readonly ReactionEmoji[]=Object.freeze(['👍','👏','❤️','😂','🎉']);
export type ParticipantRole='host'|'cohost'|'member'|'guest';
export type LobbyEntry=Readonly<{id:string;revision:string;connection:string;subject:string;name:string;role:ParticipantRole}>;
export type AdmissionState=Readonly<{status:'waiting'|'admitted'|'denied';role:ParticipantRole;expires_at?:number}>;
export type LobbyState=Readonly<{role:ParticipantRole;waiting:readonly LobbyEntry[]}>;
export type LocalInput = "camera" | "mic";
export interface ProcessorContext {readonly onError:(cause:unknown)=>void;}
export type MediaProcessor = (raw: MediaStreamTrack, context:ProcessorContext) => {track: MediaStreamTrack; dispose?: () => void} | Promise<{track: MediaStreamTrack; dispose?: () => void}>;
export interface ProcessorError {readonly code:"processor_failed"; readonly source:LocalInput; readonly cause:unknown;}
export interface DeviceStorage {
  get(source: "mic" | "camera"): string | undefined | Promise<string | undefined>;
  set(source: "mic" | "camera", deviceId: string): void | Promise<void>;
}
function waitForReconnect(backoff: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const jitter = (maximum: number) => maximum * (0.5 + Math.random() / 2);
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      if (typeof window !== "undefined") window.removeEventListener("online", online);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const due = performance.now() + jitter(backoff);
    const online = () => {
      clearTimeout(timer);
      timer = setTimeout(finish, Math.min(jitter(250), Math.max(0, due - performance.now())));
    };
    let timer = setTimeout(finish, due - performance.now());
    if (typeof window !== "undefined") window.addEventListener("online", online, {once:true});
    signal.addEventListener("abort", finish, {once:true});
  });
}

type JoinedProducer = {id: string; kind?: unknown; source?: unknown; connection?: string; expected?: boolean; paused?: boolean; replaces?: string};
type JoinedPayload = {
  actions?: string[];
  expires_in: number;
  relayUnavailable?: boolean;
  iceServers?: RTCIceServer[];
  rtpCapabilities: types.RtpCapabilities;
  separateReceiveKinds?: boolean;
  transports?: Partial<Record<TransportSlot, types.TransportOptions>>;
  roster?: RosterSnapshotPage;
  producers?: JoinedProducer[];
  memberCount?: number;
  rosterProtocol?: unknown;
  participants?: import("./session.js").Participant[];
  sharedStage?: unknown;
  maxVisibleCameras?: number;
  connection: string;
  transcription?: TranscriptionState;
  daily?: Partial<DailyState>;
  session?: string;
  incarnation?: number;
  receiverDemandRevision?: number;
  signalingResumeKey?: unknown;
  roomVideoCodecs?: string[];
  storesReceiveCapabilities?: boolean;
  producerReplacement?: number;
};
type RetiredAudioEntry = {
  producerId: string;
  consumer: types.Consumer;
  waitFor?: string;
  finish: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
type QueuedConsumer = {
  options: types.ConsumerOptions;
  resolve: (consumer: types.Consumer) => void;
  reject: (error: Error) => void;
};
type DiagnosticMediaEntry = {
  direction: "send" | "recv";
  source?: Source;
  producerId: string;
  consumerId?: string;
  kind: types.MediaKind;
  track: MediaStreamTrack | null;
  media: types.Producer | types.Consumer;
};
type SignalEnvelope =
  | {seq?: unknown; id: number; error?: {code: string; message: string}; result?: unknown}
  | {seq?: unknown; id?: undefined; event: "authorityClosed"; data?: {reason?: string}}
  | {seq?: unknown; id?: undefined; event: "producerDemand"; data: {producerId: string; revision: number; spatialLayer: number}}
  | {seq?: unknown; id?: undefined; event: "receiverEvicted"; data: {producerId: string; replacing?: boolean}}
  | {seq?: unknown; id?: undefined; event: "receiverPolicy"; data: {producerId: string; selected: boolean; connection?: string}}
  | {seq?: unknown; id?: undefined; event: "producer"; data: JoinedProducer}
  | {seq?: unknown; id?: undefined; event: "lobbyChanged" | "lobbyWake" | "roomDataChanged"}
  | {seq?: unknown; id?: undefined; event: "roleChanged"; data: {role: ParticipantRole}}
  | {seq?: unknown; id?: undefined; event: "chat"; data: ChatMessage}
  | {seq?: unknown; id?: undefined; event: "transcription"; data: TranscriptionState | undefined}
  | {seq?: unknown; id?: undefined; event: "caption"; data: CaptionEvent}
  | {seq?: unknown; id?: undefined; event: "dailyActivity"; data: Partial<DailyState>}
  | {seq?: unknown; id?: undefined; event: "hands"; data: readonly RaisedHand[]}
  | {seq?: unknown; id?: undefined; event: "reaction"; data: Reaction}
  | {seq?: unknown; id?: undefined; event: "sharedStage"; data: unknown}
  | {seq?: unknown; id?: undefined; event: "rosterDelta"; data: unknown}
  | {seq?: unknown; id?: undefined; event: "rosterSummary"; data?: {count?: unknown; recent?: unknown; cursor?: unknown}}
  | {seq?: unknown; id?: undefined; event: "participants"; data: import("./session.js").Participant[]}
  | {seq?: unknown; id?: undefined; event: "consumerLayers"; data: {consumerId: string; producerId: string; layers: {spatialLayer: number; temporalLayer?: number} | null; revision: number}}
  | {seq?: unknown; id?: undefined; event: "producerPaused" | "producerResumed"; data: {id: string; paused?: boolean}}
  | {seq?: unknown; id?: undefined; event: "producerClosed"; data: {id: string}}
  | {seq?: unknown; id?: undefined; event: "roomCodecs"; data: {video: string[]}}
  | {seq?: unknown; id?: undefined; event: "activeSpeakers"; data?: {speakers?: unknown}};
type InboundRtpStat = {
  type?: unknown;
  id: string;
  kind: string;
  packetsReceived: number;
  framesDecoded?: number;
  totalAudioEnergy?: number;
  bytesReceived: number;
};
type RosterSnapshotPage = {
  items: import("./session.js").Participant[];
  next: string | null;
  cursor: number;
};
type MediaInventory = {
  producers: {id: string; source?: Source}[];
  consumers: {id: string; producerId: string}[];
  transports?: {id: string}[];
};
type JoinRequestPayload = JoinGrant & {
  initialReceiverDemand?: InitialDemand;
  protocol: 1;
  receiverDemandProtocol: 1;
  codecNegotiation?: 1;
  producerReplacement?: 1;
  inlineRoster?: true;
  eagerTransports?: string[];
  signalingContinuity?: 1;
  demandPause?: 1;
  knownRtpCapabilities?: string;
};
function isParticipant(value: unknown): value is import('./session.js').Participant {
  return typeof value === 'object' && value !== null &&
    'connection' in value && typeof value.connection === 'string' &&
    'subject' in value && typeof value.subject === 'string';
}
function isInboundRtpStat(value: unknown): value is InboundRtpStat {
  if (typeof value !== 'object' || value === null) return false;
  return 'type' in value && value.type === 'inbound-rtp' &&
    'id' in value && typeof value.id === 'string' &&
    'kind' in value && typeof value.kind === 'string' &&
    'packetsReceived' in value && typeof value.packetsReceived === 'number' &&
    'bytesReceived' in value && typeof value.bytesReceived === 'number';
}
type ScreenPublishOptions = {simulcast?: boolean};
const cameraVideoConstraints = (deviceId?: string, exact = true): MediaTrackConstraints => {
  const c: MediaTrackConstraints = {width: {ideal: 1280, max: 1280}, height: {ideal: 720, max: 720}, frameRate: {ideal: 30, max: 30}};
  if (deviceId) c.deviceId = exact ? {exact: deviceId} : {ideal: deviceId};
  return c;
};
type MediasoupModule = typeof import('mediasoup-client');
const isMediasoupModule = (v: unknown): v is MediasoupModule => typeof v === 'object' && v !== null && 'Device' in v && typeof v.Device === 'function';
async function loadMediasoupClient(): Promise<MediasoupModule> {
  const raw: unknown = await import('mediasoup-client');
  if (isMediasoupModule(raw)) return raw;
  if (typeof raw === 'object' && raw !== null && 'default' in raw && isMediasoupModule(raw.default)) return raw.default;
  throw new FinchError('media_unavailable', 'mediasoup-client module missing Device export');
}
const isActiveSpeaker = (v: unknown): v is ActiveSpeaker =>
  typeof v === 'object' && v !== null && 'connection' in v && typeof v.connection === 'string' && 'producerId' in v && typeof v.producerId === 'string';
type RejectedOffer={kind?:string;mid?:string;ssrcs:number[]};
class SendTransportReplaced extends Error {
  constructor(cause: unknown, readonly track: MediaStreamTrack, readonly tracks: MediaStreamTrack[]) { super('Send transport replaced during publication', {cause}); }
}
function requireSync(hook: string, result: unknown): void {
  if (typeof result !== "object" || result === null || !("then" in result)) return;
  void Promise.resolve(result).catch(() => {});
  throw new TypeError(`${hook} must not be async`);
}
type ActionResults = {
  connect: void;
  join: void;
  leave: void;
  admitAll: unknown;
  toggleTranscription: TranscriptionState | undefined;
  toggleCapture: TranscriptionState | undefined;
  toggleCaptions: {enabled:boolean};
  decideLobby: unknown;
  moderateParticipant: unknown;
  setRole: unknown;
  createPoll: Poll;
  votePoll: Poll;
  closePoll: Poll;
  pinChat: ChatMessage | null;
  sendChat: ChatMessage;
  setHand: readonly RaisedHand[];
};

export class Call {
  private readonly actionsInFlight=new PendingActions<ActionResults>();

  private action<K extends keyof ActionResults>(method:K, data:unknown, target='', timeoutMs?:number){
    return this.actionsInFlight.run(method,data,()=>{
      const opId=globalThis.crypto?.randomUUID?.();
      const payload=['setRole','decideLobby','moderateParticipant'].includes(method) && data && typeof data==='object'
        ? {...data,operation_id:opId}:data;
      return this.request<ActionResults[K]>(method,payload,timeoutMs,opId);
    },target);
  }

  transcription?:TranscriptionState;
  onTranscription?: (state:TranscriptionState|undefined)=>void;
  toggleTranscription(enabled:boolean):Promise<TranscriptionState|undefined>{
    return this.action('toggleTranscription',{enabled});
  }
  toggleCapture(enabled:boolean,outputs?:CaptureOutputs):Promise<TranscriptionState|undefined>{
    return this.action('toggleCapture',{enabled,outputs},'',15000);
  }
  private receiveTranscription(state:TranscriptionState|undefined){
    this.transcription=state;
    this.onTranscription?.(state);
  }
  captions:CaptionsState=CAPTIONS_OFF;
  onCaption?: (event:CaptionEvent)=>void;
  onCaptions?: (state:CaptionsState)=>void;
  toggleCaptions(enabled:boolean):Promise<{enabled:boolean}>{return this.action('toggleCaptions',{enabled});}
  private receiveCaption(event:CaptionEvent){
    const state=applyCaptionEvent(this.captions,event);
    if(state===this.captions)return;
    this.captions=state;
    this.onCaptions?.(state);
    this.onCaption?.(event);
  }
  readonly roomData=new RoomDataClient((method,data)=>this.request(method,data));
  onLobbyChanged?:()=>void;
  admission?:AdmissionState;
  onAdmission?:(state:AdmissionState)=>void;
  private updateAdmission(state:AdmissionState){this.admission=Object.freeze({...state});this.onAdmission?.(this.admission);}
  async lobbySnapshot():Promise<LobbyState>{const state=await this.request<LobbyState>('lobbySnapshot');return Object.freeze({...state,waiting:Object.freeze(state.waiting.map(e=>Object.freeze({...e})))});}
  decideLobby(decision:'admit'|'deny',entries:readonly LobbyEntry[]){return this.action('decideLobby',{decision,entries:entries.map(e=>({id:e.id,revision:e.revision}))});}
  moderateParticipant(subject:string,kind:'remove_participant'|'ban_subject'){return this.action('moderateParticipant',{subject,kind},subject);}
  admitAll(){return this.actionsInFlight.run('admitAll',{},async()=>{
    const {waiting}=await this.lobbySnapshot();
    for(let offset=0;offset<waiting.length;offset+=100)await this.decideLobby('admit',waiting.slice(offset,offset+100));
  });}
  setRole(subject:string,role:'member'|'cohost'){return this.action('setRole',{subject,role},subject);}

  daily:DailyState=EMPTY_DAILY;
  onDaily?: (state:DailyState)=>void;
  private reactionTimer?:ReturnType<typeof setTimeout>;
  private updateDaily(patch:Partial<DailyState>){
    this.daily=Object.freeze({
      polls:patch.polls!==undefined?Object.freeze(patch.polls.map(poll=>Object.freeze({...poll,options:Object.freeze([...poll.options]),tallies:Object.freeze([...poll.tallies])}))):this.daily.polls,
      pinned:patch.pinned!==undefined?(patch.pinned?Object.freeze({...patch.pinned}):null):this.daily.pinned,
      messages:patch.messages!==undefined?Object.freeze(patch.messages.map(row=>Object.freeze({...row}))):this.daily.messages,
      hands:patch.hands!==undefined?Object.freeze(patch.hands.map(row=>Object.freeze({...row}))):this.daily.hands,
      reactions:patch.reactions!==undefined?Object.freeze(patch.reactions.map(row=>Object.freeze({...row}))):this.daily.reactions,
    });
    this.onDaily?.(this.daily);
  }
  createPoll(question:string,options:readonly string[]):Promise<Poll>{return this.action('createPoll',{question,options});}
  votePoll(poll:string,option:number):Promise<Poll>{return this.action('votePoll',{poll,option},poll);}
  closePoll(poll:string):Promise<Poll>{return this.action('closePoll',{poll},poll);}
  pinChat(message:string|null):Promise<ChatMessage|null>{return this.action('pinChat',{message});}
  sendChat(text:string):Promise<ChatMessage>{return this.action('sendChat',{text});}
  setHand(raised:boolean,connection?:string):Promise<readonly RaisedHand[]>{
    return this.action('setHand',connection?{raised,connection}:{raised},connection);
  }
  react(emoji:ReactionEmoji):Promise<Reaction>{return this.request<Reaction>('react',{emoji});}
  private receiveReaction(reaction:Reaction){
    clearTimeout(this.reactionTimer);
    const now=Date.now();
    const bounded:Reaction={...reaction,expiresAt:Math.min(now+60_000,Math.max(now+1,Number.isFinite(reaction.expiresAt)?reaction.expiresAt:now+1))};
    const nextDelay=(list:readonly Reaction[])=>{
      let earliest=Infinity;
      for(const r of list)if(r.expiresAt<earliest)earliest=r.expiresAt;
      return Math.max(1,Math.min(60_000,earliest-Date.now()));
    };
    const active=[...this.daily.reactions.filter(r=>r.connection!==bounded.connection&&r.expiresAt>now),bounded].slice(-64);
    this.updateDaily({reactions:active});
    const expire=()=>{const reactions=this.daily.reactions.filter(r=>r.expiresAt>Date.now());this.updateDaily({reactions});if(reactions.length)this.reactionTimer=setTimeout(expire,nextDelay(reactions));};
    this.reactionTimer=setTimeout(expire,nextDelay(active));
  }
  constructor(private readonly options: {
    deviceStorage?: DeviceStorage;
    iceTransportPolicy?: "all" | "relay";
    turnTransport?: "udp" | "tcp" | "tls";
    videoCodec?: VideoCodecPreference;
    audioPtime?: 20 | 40 | 60;
    onRtpSender?: (sender: RTCRtpSender, media: {source: Source}) => void;
    onRtpReceiver?: (receiver: RTCRtpReceiver, media: {producerId: string; kind: "audio" | "video"; connection?: string}) => void;
    requestTimeoutMs?: number;
    recovery?: {
      reconnectBudgetMs?: number;
      freshGrant: (reason: "reconnect" | "renew", signal?: AbortSignal) => Promise<JoinGrant>;
      recapture?: boolean;
    };
  } = {}) {
    const budget = options.recovery?.reconnectBudgetMs;
    if (budget !== undefined && (!Number.isSafeInteger(budget) || budget < 1 || budget > 2147483647))
      throw new RangeError("reconnectBudgetMs must be a positive timer duration");
    if (options.requestTimeoutMs !== undefined && (!Number.isSafeInteger(options.requestTimeoutMs) || options.requestTimeoutMs < 1 || options.requestTimeoutMs > 2147483647))
      throw new RangeError("requestTimeoutMs must be a positive timer duration");
    if (options.videoCodec !== undefined && !VIDEO_CODEC_PREFERENCES.includes(options.videoCodec)) throw new RangeError("videoCodec must be one of: auto, vp9, av1, h264, vp8");
    if (options.audioPtime !== undefined && options.audioPtime !== 20 && options.audioPtime !== 40 && options.audioPtime !== 60) throw new RangeError("audioPtime must be 20, 40 or 60");
  }
  onRoomCodecs?: (codecs: readonly string[]) => void;
  private gatewayPtime: 40 | 60 = 40;
  private negotiatedVideoCodecs?: string[];
  private roomCodecsVersion = 0;
  private receiveCapsSent = false;
  private serverStoresCaps = false;
  private receiveCapsStored = false;
  private screenSimulcastActive = false;
  private producerReplacement = false;
  private outgoingScreen?: types.Producer;
  private screenSwitchFailures = 0;
  private screenSwitchRetry?: ReturnType<typeof setTimeout>;
  private forgetScreenRetries() { clearTimeout(this.screenSwitchRetry); this.screenSwitchRetry = undefined; this.screenSwitchFailures = 0; }
  private successions = new Map<string, {id: string; closed: boolean}>();
  private codecSwitches = new Set<"camera" | "screen">();
  get roomVideoCodecs(): readonly string[] { return Object.freeze([...(this.negotiatedVideoCodecs ?? [])]); }
  private republishSource(source: Source) { return this.startPublish(source, source === "screen" && this.screenSimulcastActive ? {simulcast: true} : undefined); }
  private isVideoProducerAllowed(p: types.Producer): boolean {
    const mime = this.negotiatedVideoCodecs ? producerVideoMimeType(p)?.toLowerCase() : undefined;
    return !mime || this.negotiatedVideoCodecs!.some(c => c.toLowerCase() === mime);
  }
  private applyRoomCodecs(codecs: unknown, generation: number, reconcile: boolean) {
    if (generation !== this.generation || !Array.isArray(codecs)) return;
    const next = codecs.filter((c): c is string => typeof c === "string"), prev = this.negotiatedVideoCodecs; this.negotiatedVideoCodecs = next;
    if (!prev || prev.length !== next.length || prev.some((c, i) => c !== next[i])) { this.roomCodecsVersion++; this.forgetScreenRetries(); this.onRoomCodecs?.(this.roomVideoCodecs); }
    if (reconcile) this.reconcileActiveVideoCodecs(generation);
  }
  private receiveCapabilities() { return this.transports.rtpCapabilities && receivableCapabilities(this.transports.rtpCapabilities, this.detectedHandlerName); }
  private async syncReceiveCapabilities(generation: number, reconcile: boolean) {
    if (!this.actions.has("subscribe") || this.receiveCapsSent || !this.transports.rtpCapabilities) return;
    this.receiveCapsStored = this.serverStoresCaps;
    const reply = await this.request<{roomVideoCodecs?: string[]}>("setReceiveCapabilities", {rtpCapabilities: this.receiveCapabilities()}).catch(() => undefined);
    if (generation !== this.generation) return;
    if (!reply) { this.receiveCapsStored = false; return; }
    this.receiveCapsSent = true; if (reply.roomVideoCodecs) this.applyRoomCodecs(reply.roomVideoCodecs, generation, reconcile);
  }
  private forgetProducer(id: string) {
    this.successions.delete(id);
    this.closeRetiredAudio(id);
    this.tombstones.add(id);this.policySelection.delete(id);this.policyStamps.delete(id);this.policyPaused.delete(id);this.subscriptionEvictions.delete(id);this.clearEvictionTimer(id);
    if(this.demandConfigured){
      this.visibleDemand=this.visibleDemand.filter(d=>d.producerId!==id);
      this.pinnedDemand=this.pinnedDemand.filter(d=>d.producerId!==id);
    }
    if(this.announced.delete(id))this.onPublications?.(this.getPublications());
    this.buffered = this.buffered.filter(p => p.id !== id);
    this.consumers.get(id)?.close();
    this.consumers.delete(id);
    this.onTrackClosed?.(id);
    for(const [old,next] of this.successions)if(next.id===id){this.successions.delete(old);if(next.closed)this.forgetProducer(old);}
  }
  private awaitSuccessor(old: string, id: string, closed = false) {
    this.successions.set(old,{id,closed});
  }
  private successorOf(id: string) { return [...this.successions].find(([,next])=>next.id===id); }
  private async presentSuccessor(consumer: types.Consumer, connection?: string) {
    const generation=this.generation,id=consumer.producerId;
    const current=()=>generation===this.generation&&this.consumers.get(id)===consumer;
    const started=performance.now();
    while(current()&&this.successorOf(id)){
      const rows:InboundRtpStat[]=[];
      (await consumer.getStats().catch(()=>undefined))?.forEach(row=>rows.push(row));
      if(rows.some(row=>row.type==='inbound-rtp'&&(row.framesDecoded??0)>0))break;
      await new Promise(resolve=>setTimeout(resolve,performance.now()-started<SUCCESSOR_SOON_MS?30:250));
    }
    if(!current())return;
    const entry=this.successorOf(id),previous=entry&&this.consumers.get(entry[0]);
    if(entry)this.successions.delete(entry[0]);
    if(previous)markSuccessor(previous.track,consumer.track);
    this.onTrack?.(consumer.track,id,connection);
    if(!entry)return;
    this.consumers.delete(entry[0]);
    this.forgetProducer(entry[0]);
    if(!previous)return;
    await new Promise(resolve=>setTimeout(resolve,SUCCESSOR_FADE_MS));
    previous.close();
    if(generation===this.generation&&!entry[1].closed)await this.request("closeConsumer",{consumerId:previous.id}).catch(()=>{});
  }
  private async replaceScreen(p: types.Producer, track: MediaStreamTrack, generation: number) {
    this.retained.set("screen", track); this.publications.delete("screen");
    this.outgoingScreen = p; clearTimeout(this.screenSwitchRetry);
    try {
      await this.republishSource("screen");
      this.forgetScreenRetries();
      const until = performance.now() + SCREEN_OVERLAP_MS;
      const replacement = this.publications.get("screen");
      while (generation === this.generation && this.outgoingScreen === p && !p.closed && replacement && this.isVideoProducerAllowed(replacement) && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
    } catch (error) {
      if (!this.keepScreen(p, track, generation)) throw error;
      if (error instanceof AuthorizationError && error.code === "scope_mismatch") {
        this.forgetScreenRetries();
        await this.reconcileInventory(this.recoveryEpoch).catch(() => {});
        if (generation === this.generation && this.state === "joined" && this.publications.get("screen") === p && this.desired.has("screen") && track.readyState === "live") await this.republishRetained("screen", p, track, generation);
        return;
      }
      if (this.screenSwitchFailures < SCREEN_SWITCH_RETRIES) {
        this.screenSwitchRetry = setTimeout(() => this.reconcileActiveVideoCodecs(generation), 1_000 * 2 ** this.screenSwitchFailures++);
        unrefTimer(this.screenSwitchRetry);
      }
      throw error;
    } finally {
      if (this.outgoingScreen === p) await this.closeOutgoingScreen();
      if (!this.publications.has("screen") && !this.sendReplacement && !this.recovering) { if (this.retained.get("screen") === track) this.retained.delete("screen"); this.stopUnownedTrack(track); }
    }
  }
  private keepScreen(p: types.Producer, track: MediaStreamTrack, generation: number) {
    if (generation !== this.generation || this.state !== "joined" || this.outgoingScreen !== p || p.closed || track.readyState !== "live" || !this.desired.has("screen") || this.publications.has("screen")) return false;
    this.outgoingScreen = undefined; this.retained.delete("screen"); this.publications.set("screen", p);
    void this.applySenderDemand(p.id);this.emitLocalTracks();
    return true;
  }
  private async closeOutgoingScreen() {
    const p = this.outgoingScreen;
    if (!p) return;
    this.outgoingScreen = undefined; this.senderDemand.delete(p.id); p.close();
    try { await this.request("closeProducer", {producerId: p.id}); } catch { if (this.resumeKey) this.pendingProducerCloses.add(p.id); }
  }
  private async republishRetained(source: Source, p: types.Producer, track: MediaStreamTrack, generation: number, measure = false) {
    this.retained.set(source, track); this.publications.delete(source); this.senderDemand.delete(p.id); p.close();
    try {
      try { await this.request("closeProducer", {producerId: p.id}); } catch (error) { if (this.resumeKey) this.pendingProducerCloses.add(p.id); if (measure) throw error; }
      if (generation !== this.generation || this.state !== "joined" || !this.desired.has(source)) return undefined;
      await (measure ? this.measureHealthPhase(p.id, "republish", () => this.republishSource(source)) : this.republishSource(source));
      const replacement = this.publications.get(source);
      if (replacement?.track === track) {
        const video = this.videoMeters.get(p.id); if (video) { this.videoMeters.delete(p.id); this.videoMeters.set(replacement.id, video); }
        const audio = this.meters.get(p.id); if (audio) { this.meters.delete(p.id); this.meters.set(replacement.id, audio); }
      }
      return replacement;
    } finally { if (this.retained.get(source) === track && !this.publications.has(source) && !this.sendReplacement && !this.recovering) { this.retained.delete(source); this.stopUnownedTrack(track); } }
  }
  private codecSwitchHistory = new Map<'camera' | 'screen', number[]>();
  private codecRetryTimers = new Map<'camera' | 'screen', ReturnType<typeof setTimeout>>();
  private reconcileActiveVideoCodecs(generation: number) {
    if (!this.negotiatedVideoCodecs || generation !== this.generation || this.state !== "joined") return;
    for (const source of ["camera", "screen"] as const) {
      const p = this.publications.get(source);
      if (!p || this.isVideoProducerAllowed(p) || this.codecSwitches.has(source)) continue;
      const now = performance.now();
      const recent = (this.codecSwitchHistory.get(source) ?? []).filter(at => now - at < 10_000);
      if (recent.length >= 6) {
        if (!this.codecRetryTimers.has(source)) {
          const wait = Math.max(250, 10_000 - (now - recent[0]!) + 50);
          this.codecRetryTimers.set(source, setTimeout(() => {
            this.codecRetryTimers.delete(source);
            this.reconcileActiveVideoCodecs(generation);
          }, wait));
        }
        continue;
      }
      recent.push(now);
      this.codecSwitchHistory.set(source, recent);
      this.codecSwitches.add(source); const startedVersion = this.roomCodecsVersion;
      void (async () => {
        try {
          await this.sourceTails.get(source)?.catch(() => {});
          if (generation !== this.generation || this.state !== "joined" || this.publications.get(source) !== p || !this.desired.has(source) || this.isVideoProducerAllowed(p) || p.track?.readyState !== "live") return;
          await (source === "screen" && this.producerReplacement ? this.replaceScreen(p, p.track, generation) : this.republishRetained(source, p, p.track, generation));
        } catch (error) { if (generation === this.generation) this.reportError(error); }
        finally {
          this.codecSwitches.delete(source); const current = this.publications.get(source);
          if (generation === this.generation && this.state === "joined" && this.roomCodecsVersion !== startedVersion && current && !this.isVideoProducerAllowed(current)) {
            this.reconcileActiveVideoCodecs(generation);
          }
        }
      })();
    }
  }
  onRecoveryChange?: (state: "recovering" | "media_pending" | "exhausted" | "authority_required" | undefined) => void;
  private authorityRoute?: Readonly<{project:string;room:string;session?:string;incarnation?:number}>;
  private validateRecoveryGrant(grant:{project:string;room:string;session?:string;incarnation?:number}) {
    if (!this.authorityRoute || grant.project !== this.authorityRoute.project || grant.room !== this.authorityRoute.room || grant.session !== this.authorityRoute.session || grant.incarnation !== this.authorityRoute.incarnation)
      throw new AuthorizationError("scope_mismatch", "Fresh authorization must target the active session incarnation");
  }
  private pendingLocalTracks = new Map<Source, MediaStreamTrack>();
  private mediaClientPromise?: Promise<typeof import('mediasoup-client')>;
  private detectedHandlerName?: string;
  private preloadedDevice?: { key: string; promise: Promise<Device> };
  onLocalTracks?: (tracks:Readonly<Partial<Record<Source,MediaStreamTrack>>>)=>void;
  localTracks():Readonly<Partial<Record<Source,MediaStreamTrack>>> {
    const switching=this.outgoingScreen?.track;
    return Object.freeze({...Object.fromEntries(switching?.readyState==='live'?[['screen',switching]]:[]),...Object.fromEntries(this.previews),...Object.fromEntries(this.pendingLocalTracks),...Object.fromEntries([...this.publications].flatMap(([source,p])=>p.track?.readyState==='live'?[[source,p.track]]:[]))});
  }
  private routerCaps?: string;
  private fillCapabilities(reply: {rtpCapabilities?: types.RtpCapabilities}, known?: string) {
    if (reply.rtpCapabilities) this.routerCaps = JSON.stringify(reply.rtpCapabilities);
    else if (known) { reply.rtpCapabilities = JSON.parse(known); this.routerCaps = known; }
  }
  private rtpCapsCacheKey() {
    if (this.signalingUrl) {
      try { return `flock:rtpCapabilities:v2:${new URL(this.signalingUrl).origin}`; } catch {}
    }
    if (typeof location !== 'undefined') return `flock:rtpCapabilities:v2:${location.origin}`;
    return 'flock:rtpCapabilities:v2';
  }
  private ensureMediaClient() {
    if (!this.mediaClientPromise) {
      const pending = loadMediasoupClient().then((mod) => {
        try { this.detectedHandlerName ??= mod.detectDevice(); } catch {}
        return mod;
      });
      void pending.catch(() => { if (this.mediaClientPromise === pending) this.mediaClientPromise = undefined; });
      this.mediaClientPromise = pending;
    }
    return this.mediaClientPromise;
  }
  preloadMedia(routerRtpCapabilities?: types.RtpCapabilities) {
    const client = this.ensureMediaClient();
    let caps = routerRtpCapabilities;
    if (!caps && typeof localStorage !== 'undefined') {
      try {
        const cached = localStorage.getItem(this.rtpCapsCacheKey());
        if (cached) caps = JSON.parse(cached);
      } catch {}
    }
    if (caps && typeof RTCPeerConnection !== 'undefined') {
      const key = JSON.stringify(caps);
      if (this.preloadedDevice?.key !== key) {
        const targetCaps = caps;
        const promise = this.buildMediaDevice().then(async (device) => {
          await device.load({ routerRtpCapabilities: targetCaps });
          return device;
        });
        void promise.catch(() => {
          if (this.preloadedDevice?.promise === promise) this.preloadedDevice = undefined;
        });
        this.preloadedDevice = { key, promise };
      }
    }
    return client;
  }
  onProcessorError?: (event:ProcessorError)=>void;
  private processors=new Map<LocalInput,MediaProcessor>();
  private processing=new Map<LocalInput,{raw:MediaStreamTrack;track:MediaStreamTrack;dispose?:()=>void}>();
  private disposeProcessor(source:LocalInput,graph:{dispose?:()=>void}) {
    try{graph.dispose?.();}catch(cause){this.onProcessorError?.({code:'processor_failed',source,cause});}
  }
  private releaseProcessing(source:LocalInput, stopRaw=true) {
    const old=this.processing.get(source);this.processing.delete(source);
    if(!old)return;
    this.disposeProcessor(source,old);
    if(old.track!==old.raw)old.track.stop();if(stopRaw)old.raw.stop();
  }
  private async processInput(source:LocalInput,raw:MediaStreamTrack,current:()=>boolean=()=>true) {
    const existing=this.processing.get(source);
    if(existing && (existing.track===raw || existing.raw===raw))return existing.track;
    const processor=this.processors.get(source),generation=this.generation;
    if(!processor)return raw;
    try{
      let committed=false,failed=false,failure:unknown;
      let output:{track:MediaStreamTrack;dispose?:()=>void};
      const onError=(cause:unknown)=>{
        if(!committed){failed=true;failure=cause;return;}
        if(this.processing.get(source)?.track!==output.track || raw.readyState!=='live')return;
        this.onProcessorError?.({code:'processor_failed',source,cause});
        void this.setProcessor(source,undefined).catch(error=>this.reportError(error));
      };
      output=await processor(raw,{onError});
      if(failed){if(output.track!==raw)output.track.stop();this.disposeProcessor(source,output);throw failure;}
      if(output.track.kind!==raw.kind || output.track.readyState!=='live'){
        if(output.track!==raw)output.track.stop();this.disposeProcessor(source,output);throw new Error('Processor must return a live track of the same kind');
      }
      if(generation!==this.generation || !current() || raw.readyState!=='live'){if(output.track!==raw)output.track.stop();this.disposeProcessor(source,output);raw.stop();throw new FinchError('obsolete_capture','Processing cancelled');}
      this.processing.set(source,{raw,...output});
      committed=true;
      output.track.addEventListener('ended',()=>onError(new Error('Processor output ended')),{once:true});
      return output.track;
    }catch(cause){if(cause instanceof FinchError && cause.code==='obsolete_capture')throw cause;this.onProcessorError?.({code:'processor_failed',source,cause});if(generation===this.generation && current())this.processing.set(source,{raw,track:raw});return raw;}
  }
  setProcessor(source:LocalInput,processor:MediaProcessor|undefined):Promise<void> {
    const previous=this.sourceTails.get(source)??Promise.resolve();
    const work=previous.catch(()=>{}).then(async()=>{
      const generation=this.generation;
      const producer=this.publications.get(source),preview=this.previews.get(source);
      const old=this.processing.get(source),raw=old?.raw??producer?.track??preview;
      if(processor)this.processors.set(source,processor);else this.processors.delete(source);
      if(!raw)return;
      this.processing.delete(source);
      const current=()=>generation===this.generation && (producer?this.publications.get(source)===producer:this.previews.get(source)===preview);
      let track=raw;
      try{
        if(processor)track=await this.processInput(source,raw,current);
        if(!current())throw new FinchError('obsolete_capture','Processor activation cancelled');
      }catch(error){
        if(this.processing.get(source)?.raw===raw)this.releaseProcessing(source,false);
        if(old && generation===this.generation){
          if(old.track.readyState!=='live'){this.disposeProcessor(source,old);old.raw.stop();}
          else if(!this.processing.has(source))this.processing.set(source,old);
        }
        throw error;
      }
      const candidate=this.processing.get(source);
      try{if(producer)await producer.replaceTrack({track});else this.previews.set(source,track);}
      catch(error){this.releaseProcessing(source,false);if(old)this.processing.set(source,old);throw error;}
      if(producer)this.releaseActivityMeters(producer.id);
      if(old){this.disposeProcessor(source,old);if(old.track!==raw && old.track!==track)old.track.stop();}
      if(!candidate)this.processing.delete(source);
      this.emitLocalTracks();
    });
    const tail=work.catch(()=>{});
    this.sourceTails.set(source,tail);
    return work.finally(()=>this.endSourceTail(source,tail));
  }
  private endSourceTail(source: Source, tail: Promise<void>) {
    if (this.sourceTails.get(source) === tail) this.sourceTails.delete(source);
    if (!this.deferredPhantomReconcile || this.resumingSignal) return;
    this.deferredPhantomReconcile = false;
    void this.reconcileInventory(this.recoveryEpoch).catch(() => {});
  }
  private previews = new Map<"mic" | "camera", MediaStreamTrack>();
  private previewIntents = new Map<"mic" | "camera", symbol>();
  devices() { return navigator.mediaDevices.enumerateDevices(); }
  async preview(source: "mic" | "camera", deviceId?: string): Promise<MediaStreamTrack> {
    if (this.state === 'joined') throw new FinchError('invalid_state','Preview is only available before joining');
    const intent=Symbol(source);this.previewIntents.set(source,intent);
    const remembered=deviceId ?? await this.readStoredDevice(source);
    const devices=await this.devices();
    const selected=remembered && devices.some(d=>d.deviceId===remembered && d.kind===(source==='mic'?'audioinput':'videoinput')) ? remembered : '';
    const stream=await navigator.mediaDevices.getUserMedia({audio:source==='mic'?(selected?{deviceId:{exact:selected}}:true):false,video:source==='camera'?cameraVideoConstraints(selected || undefined):false});
    const track=stream.getTracks()[0];
    if(this.previewIntents.get(source)!==intent){
      stream.getTracks().forEach(t=>t.stop());throw new FinchError('obsolete_capture','Preview cancelled');
    }
    const old=this.previews.get(source),oldProcessing=this.processing.get(source);const output=await this.processInput(source,track,()=>this.previewIntents.get(source)===intent);
    if(this.previewIntents.get(source)!==intent){this.releaseProcessing(source);track.stop();throw new FinchError('obsolete_capture','Preview cancelled');}
    this.previews.set(source,output);if(oldProcessing){this.disposeProcessor(source,oldProcessing);if(oldProcessing.raw!==track)oldProcessing.raw.stop();}old?.stop();
    this.emitLocalTracks();
    await this.rememberDevice(source, track.getSettings().deviceId ?? '');
    return this.previews.get(source)!;
  }
  releasePreview() {
    this.previewIntents.clear();for(const [source,track] of this.previews){this.releaseProcessing(source);track.stop();}this.previews.clear();this.emitLocalTracks();
  }
  private stopUnownedTrack(track?: MediaStreamTrack | null) {
    if(track?.readyState==='live' && this.outgoingScreen?.track!==track && ![...this.retained.values()].includes(track) && ![...this.previews.values()].includes(track) &&
      ![...this.publications.values()].some(p=>p.track===track))track.stop();
  }
  private emitLocalTracks(){this.onLocalTracks?.(this.localTracks());}
  onMediaHealth?: (health:ReturnType<Call['mediaHealth']>)=>void;
  onConnectionQuality?: (quality: ConnectionQualitySnapshot) => void;
  connectionQuality(): ConnectionQualitySnapshot { return this.health.connectionQuality(); }
  private currentActiveSpeakers: readonly ActiveSpeaker[] = Object.freeze([]);
  onActiveSpeakers?: (speakers: readonly ActiveSpeaker[]) => void;
  activeSpeakers(): readonly ActiveSpeaker[] { return this.currentActiveSpeakers; }
  private setActiveSpeakers(raw: unknown) {
    const next = Array.isArray(raw) ? raw.filter(isActiveSpeaker) : [], prev = this.currentActiveSpeakers;
    if (prev.length === next.length && prev.every((s, i) => s.connection === next[i].connection && s.producerId === next[i].producerId)) return;
    this.onActiveSpeakers?.(this.currentActiveSpeakers = Object.freeze(next.map(s => Object.freeze({ connection: s.connection, producerId: s.producerId }))));
  }
  private rosterCursor=0;
  private rosterMembers=new Map<string,import("./session.js").Participant>();
  private rosterSync?:Promise<void>;
  private rosterDirty=false;
  private rosterSummaryTimer?:ReturnType<typeof setTimeout>;
  rosterCount=0;
  async *participants():AsyncGenerator<import("./session.js").Participant[]> {
    const generation=this.generation;
    if(this.state==='joined'&&(this.rosterSync||this.rosterSummaryTimer||this.rosterDirty)){
      clearTimeout(this.rosterSummaryTimer);this.rosterSummaryTimer=undefined;
      await (this.rosterSync??this.syncRoster());
    }
    if(generation!==this.generation)return;
    const members=[...this.rosterMembers.values()];
    for(let offset=0;offset<members.length;offset+=64)yield members.slice(offset,offset+64);
  }
  onParticipantDelta?: (change:{cursor:number;participant?:import("./session.js").Participant;removed?:string;reset?:boolean})=>void;
  sharedStage?: SharedStageState;
  onSharedStage?: (stage:SharedStageState|undefined)=>void;
  applySharedStage(data:unknown):void{
    if(!data||typeof data!=='object')return;
    const version='version'in data?data.version:undefined;
    const epoch='epoch'in data?data.epoch:undefined;
    if(typeof version!=='number'||typeof epoch!=='number')return;
    const cur=this.sharedStage;
    if(cur&&(epoch<cur.epoch||(epoch===cur.epoch&&version<=cur.version)))return;
    const rawMembers='members'in data?data.members:undefined;
    const members=Array.isArray(rawMembers)?rawMembers.filter((m):m is string=>typeof m==='string'):[];
    const rawSpotlight='spotlight'in data?data.spotlight:undefined;
    const spotlight=typeof rawSpotlight==='string'?rawSpotlight:null;
    const active='active'in data&&!!data.active;
    this.sharedStage=Object.freeze({active,version,epoch,members:Object.freeze(members),spotlight});
    this.onSharedStage?.(this.sharedStage);
  }
  private trackRosterSize(joined:JoinedPayload):Promise<void>|void{
    const count=joined.memberCount;
    if(typeof count==='number'&&Number.isSafeInteger(count)&&count>=0)this.rosterCount=count;
    if(joined.roster && !joined.roster.next && Array.isArray(joined.roster.items) && typeof joined.roster.cursor==='number'){
      this.rosterMembers=new Map();
      for(const p of joined.roster.items)this.rosterMembers.set(p.connection,{...p,local:p.connection===this.localConnection});
      this.rosterCursor=joined.roster.cursor;
      this.rosterCount=Math.max(this.rosterCount,this.rosterMembers.size);
      this.emitParticipants();
      return;
    }
    if(joined.rosterProtocol&&(typeof count!=='number'||count<=64))return this.syncRoster();
    if(joined.rosterProtocol){this.rosterDirty=true;this.kickRosterSync();return;}
    this.onParticipants?.(joined.participants??[]);
  }
  private lastParticipantsEmitAt=0;
  private participantsEmitTimer?:ReturnType<typeof setTimeout>;
  private emitParticipants(){
    const now=Date.now();
    if(now-this.lastParticipantsEmitAt>=100){
      this.lastParticipantsEmitAt=now;
      if(this.participantsEmitTimer){clearTimeout(this.participantsEmitTimer);this.participantsEmitTimer=undefined;}
      this.onParticipants?.([...this.rosterMembers.values()]);
      return;
    }
    if(this.participantsEmitTimer)return;
    this.participantsEmitTimer=setTimeout(()=>{
      this.participantsEmitTimer=undefined;
      this.lastParticipantsEmitAt=Date.now();
      this.onParticipants?.([...this.rosterMembers.values()]);
    },100);
  }
  private applyRosterDelta(d:unknown):boolean{
    if(!d||typeof d!=='object')return true;
    const cursor='cursor'in d?d.cursor:undefined;
    if(typeof cursor!=='number')return true;
    if(cursor<=this.rosterCursor)return true;
    if(cursor!==this.rosterCursor+1)return false;
    const removed='removed'in d?d.removed:undefined;
    const rawParticipant='participant'in d?d.participant:undefined;
    const participant=isParticipant(rawParticipant)?rawParticipant:undefined;
    if(typeof removed==='string')this.rosterMembers.delete(removed);
    else if(participant)this.rosterMembers.set(participant.connection,{...participant,local:participant.connection===this.localConnection});
    this.rosterCursor=cursor;this.rosterCount=this.rosterMembers.size;this.emitParticipants();
    this.onParticipantDelta?.({cursor,removed:typeof removed==='string'?removed:undefined,participant:participant?this.rosterMembers.get(participant.connection):undefined});
    return true;
  }
  private kickRosterSync(){
    if(this.rosterSync){this.rosterDirty=true;return;}
    if(this.rosterSummaryTimer)clearTimeout(this.rosterSummaryTimer);
    this.rosterSummaryTimer=setTimeout(()=>{this.rosterSummaryTimer=undefined;void this.syncRoster().catch(e=>this.reportError(toError(e)));},1000);
  }
  private syncRoster():Promise<void> {
    this.rosterDirty=true;
    if(this.rosterSync)return this.rosterSync;
    const generation=this.generation;
    const work=(async()=>{
      let members=new Map<string,import("./session.js").Participant>();
      let cursor=0,snapshotted=false;
      for(let round=0;round<6;round++){
        this.rosterDirty=false;
        try{
          if(cursor===0||!snapshotted){
            members=new Map<string,import("./session.js").Participant>();
            let next:string|null=null,snapPages=0;
            do {
              const page:RosterSnapshotPage=await this.request<RosterSnapshotPage>("rosterSnapshot",next?{next}:{});
              for(const p of page.items)members.set(p.connection,{...p,local:p.connection===this.localConnection});
              next=page.next;cursor=page.cursor;snapPages++;
            }while(next&&snapPages<128);
            snapshotted=true;
          }
          let more:boolean,guard=0;
          do {
            const page=await this.request<{items:{removed?:string;participant?:import("./session.js").Participant}[];cursor:number;more:boolean}>("rosterDeltas",{cursor});
            for(const d of page.items)if(d.removed)members.delete(d.removed);else if(d.participant)members.set(d.participant.connection,{...d.participant,local:d.participant.connection===this.localConnection});
            cursor=page.cursor;more=page.more;guard++;
          }while(more&&guard<8);
        }catch(e){
          if(errorCode(e)==='roster_reset'){cursor=0;snapshotted=false;continue;}
          throw e;
        }
        if(generation!==this.generation)return;
        this.rosterMembers=members;this.rosterCursor=cursor;this.rosterCount=members.size;
        this.onParticipants?.([...members.values()]);
        this.onParticipantDelta?.({cursor,reset:true});
        return;
      }
    })();
    this.rosterSync=work;
    void work.finally(()=>{if(this.rosterSync===work)this.rosterSync=undefined;}).catch(()=>{});
    return work;
  }
  private localConnection?:string;
  private lastCloseReason?:string;
  private healthEvidence=new HealthEvidence();
  private healthRead?:Promise<Evidence>;
  private readHealthEvidence():Promise<Evidence>{
    if(this.healthRead)return this.healthRead;
    const evidence=this.healthEvidence;
    const read=this.request<HealthReply>("mediaEvidence",evidence.request).then(reply=>evidence.apply(reply)).finally(()=>{if(this.healthRead===read)this.healthRead=undefined;});
    this.healthRead=read;
    return read;
  }
  private health = new MediaHealth<Source,types.Producer,types.Consumer>({
    isCurrent:generation=>generation===this.generation,
    isJoined:()=>this.state==='joined',
    hidden:()=>typeof document!=="undefined" && document.visibilityState==="hidden",
    onVisible:resume=>{
      if(typeof document==="undefined")return ()=>{};
      const onChange=()=>{if(document.visibilityState!=="hidden")resume();};
      document.addEventListener("visibilitychange",onChange);
      return ()=>document.removeEventListener("visibilitychange",onChange);
    },
    evidence:()=>this.readHealthEvidence(),
    publications:()=>this.publications,
    consumers:()=>this.consumers,
    receiveTransports:()=>{const [,recv,audio]=this.transports.all();return [recv,audio];},
    receiveSlot:kind=>this.transports.receiveSlot(kind),
    sourceActive:producer=>this.sourceActive(producer),
    policyPaused:id=>this.policyPaused.has(id),
    tombstoned:id=>this.tombstones.has(id),
    subscribe:producer=>this.subscribe(producer.id,producer.connection,producer.kind),
    closeConsumer:async(id,consumer)=>{if(!this.successions.has(id))await this.closeHealthConsumer(id,consumer);},
    repairSender:(action,source,producer,track,generation)=>this.repairHealthSender(action,source,producer,track,generation),
    repairReceiver:(action,producer,consumer,generation)=>this.repairHealthReceiver(action,producer,consumer,generation),
    onSlotHealthy:slot=>this.transports.markHealthy(slot),
    finishSample:()=>this.pruneActivityMeters(),
    measure:(id,phase,work)=>this.measureHealthPhase(id,phase,work),
    observeStats:rows=>this.recordNativeStats(rows),
    onUpdate:()=>this.onMediaHealth?.(this.mediaHealth()),
    onConnectionQuality:quality=>this.onConnectionQuality?.(quality),
    record:(id,action)=>this.recordHealth(id,action),
    exhausted:()=>this.reportError(new FinchError("media_recovery_exhausted","Media recovery exhausted")),
  });
  private videoMeters = new Map<string,{video:HTMLVideoElement;canvas:HTMLCanvasElement;ctx?:CanvasRenderingContext2D|null;pixels?:Uint8ClampedArray}>();
  private meters = new Map<string, {context:AudioContext; analyser:AnalyserNode; values:Float32Array<ArrayBuffer>}>();
  private healthEvents: {at:number;activation:number;id:string;action:string}[] = [];
  private healthPhases: {at:number;endedAt:number;ms:number;activation:number;id:string;phase:string}[] = [];
  private layerSyncs = new Map<string,{spatial?:number;changedAt:number;revision:number;pending:boolean;timer?:ReturnType<typeof setTimeout>}>();
  private keyframeRequests = new Map<string,Promise<void>>();
  private lastKeyFrameAt = new Map<string,number>();
  private requestVideoKeyFrame(consumer:types.Consumer, coalesceRecent = false):Promise<void> {
    const generation=this.generation;
    const current=()=>generation===this.generation&&this.state==='joined'&&!consumer.closed&&this.consumers.get(consumer.producerId)===consumer&&!this.policyPaused.has(consumer.producerId);
    if(!current())return Promise.reject(new FinchError('obsolete_activation','Decoder ownership changed'));
    const existing=this.keyframeRequests.get(consumer.id);if(existing)return existing;
    if(coalesceRecent){
      const lastAt=this.lastKeyFrameAt.get(consumer.id);
      if(lastAt!==undefined&&Date.now()-lastAt<250)return Promise.resolve();
    }
    const work=this.request('requestKeyFrame',{consumerId:consumer.id}).then(()=>{
      if(!current())throw new FinchError('obsolete_activation','Decoder ownership changed');
      this.lastKeyFrameAt.set(consumer.id,Date.now());
    });
    this.keyframeRequests.set(consumer.id,work);
    void work.finally(()=>{if(this.keyframeRequests.get(consumer.id)===work)this.keyframeRequests.delete(consumer.id);}).catch(()=>{});
    return work;
  }
  private syncDecoderLayer(data:{producerId:string;consumerId:string;layers?:{spatialLayer:number}|null}) {
    const consumer=this.consumers.get(data.producerId);
    if(!consumer||consumer.closed||consumer.id!==data.consumerId||consumer.kind!=='video'||this.policyPaused.has(data.producerId))return;
    let sync=this.layerSyncs.get(consumer.id);
    if(!sync){sync={changedAt:0,revision:0,pending:false};this.layerSyncs.set(consumer.id,sync);}
    if(!data.layers){clearTimeout(sync.timer);sync.timer=undefined;sync.spatial=undefined;return;}
    if(sync.spatial===data.layers.spatialLayer)return;
    sync.spatial=data.layers.spatialLayer;sync.changedAt=Date.now();++sync.revision;
    if(sync.pending)return;
    const generation=this.generation,state=sync;
    const owned=()=>generation===this.generation&&this.state==='joined'&&!consumer.closed&&this.consumers.get(data.producerId)===consumer&&!this.policyPaused.has(data.producerId)&&this.layerSyncs.get(consumer.id)===state&&state.spatial!==undefined;
    const schedule=()=>{
      clearTimeout(state.timer);
      state.timer=setTimeout(()=>{
        state.timer=undefined;if(!owned())return;
        const revision=state.revision;state.pending=true;
        void this.requestVideoKeyFrame(consumer, true).catch(()=>{}).finally(()=>{
          state.pending=false;
          if(owned()&&state.revision!==revision)schedule();
        });
      },Math.max(0,500-(Date.now()-state.changedAt)));
    };
    schedule();
  }
  private clearDecoderLayer(id:string) {
    clearTimeout(this.layerSyncs.get(id)?.timer);this.layerSyncs.delete(id);
    this.keyframeRequests.delete(id);
    this.lastKeyFrameAt.delete(id);
  }
  private recordHealthPhase(id:string,phase:string,at:number,activation:number) {
    const endedAt=Date.now();
    this.healthPhases.push({at,endedAt,ms:endedAt-at,activation,id,phase});
    if(this.healthPhases.length>160)this.healthPhases.shift();
  }
  private async measureHealthPhase<T>(id:string,phase:string,work:()=>Promise<T>):Promise<T> {
    const at=Date.now(),activation=this.generation;
    try{return await work();}
    finally{this.recordHealthPhase(id,phase,at,activation);}
  }
  mediaHealth() {return this.health.snapshot();}
  mediaOwner(id: string): {connection: string; source: Source} | undefined {
    for (const [source, producer] of this.publications) if (producer.id === id && this.localConnection) return {connection: this.localConnection, source};
    for (const [producerId, consumer] of this.consumers) {
      const publication = this.announced.get(producerId);
      if ((consumer.id === id || producerId === id) && publication?.connection && publication.source) return {connection: publication.connection, source: publication.source};
    }
    return undefined;
  }
  private recordHealth(id:string, action:string) {
    this.healthEvents.push({at:Date.now(),activation:this.generation,id,action});
    if(this.healthEvents.length>60)this.healthEvents.shift();
  }
  private recordNativeStats(rows:StatsRow[]) {
    const at = Date.now();
    for(const entry of extractReportStats(rows))this.reportMedia.push({at,...entry});
    this.reportMedia=this.reportMedia.slice(-64);
  }
  private releaseActivityMeters(id:string) {
    const video=this.videoMeters.get(id);
    if(video){video.video.pause();video.video.srcObject=null;this.videoMeters.delete(id);}
    const audio=this.meters.get(id);
    if(audio){void audio.context.close();this.meters.delete(id);}
  }
  private sourceActive(p:types.Producer): boolean {
    if(this.senderDemand.get(p.id)?.layer===NOBODY_WATCHING)return false;
    const track=p.track;
    if(!track || track.readyState!=="live" || !track.enabled || track.muted)return false;
    if(p.kind==="video"){
      let meter=this.videoMeters.get(p.id);
      if(!meter){
        const video=document.createElement("video"),canvas=document.createElement("canvas");
        video.muted=true;video.playsInline=true;video.srcObject=new MediaStream([track]);
        canvas.width=16;canvas.height=16;meter={video,canvas,ctx:canvas.getContext("2d",{willReadFrequently:true})};this.videoMeters.set(p.id,meter);
        void video.play().catch(()=>{});return false;
      }
      if(meter.video.readyState<2)return false;
      try{
        const ctx=meter.ctx??(meter.ctx=meter.canvas.getContext("2d",{willReadFrequently:true}));if(!ctx)return false;
        ctx.drawImage(meter.video,0,0,16,16);
        const pixels=ctx.getImageData(0,0,16,16).data,old=meter.pixels;meter.pixels=pixels;
        if(!old)return false;
        for(let i=0;i<pixels.length;i+=4){
          if(Math.abs(pixels[i]-old[i])>12 || Math.abs(pixels[i+1]-old[i+1])>12 || Math.abs(pixels[i+2]-old[i+2])>12)return true;
        }
        return false;
      }catch{return false;}
    }
    let meter=this.meters.get(p.id);
    if(!meter){
      const context=new AudioContext(),analyser=context.createAnalyser();
      context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
      meter={context,analyser,values:new Float32Array(analyser.fftSize)};this.meters.set(p.id,meter);
    }
    if(meter.context.state!=="running"){void meter.context.resume().catch(()=>{});return false;}
    meter.analyser.getFloatTimeDomainData(meter.values);
    let energy=0;
    for(let i=0;i<meter.values.length;i++){const v=meter.values[i];energy+=v*v;}
    return energy/meter.values.length>0.00001;
  }
  private senderRepairs=new Map<types.Producer,{done:Promise<void>;renewed:boolean}>();
  private async repairHealthSender(action:SenderRepair,source:Source,p:types.Producer,track:MediaStreamTrack,generation:number) {
    if(action==='replace_track'){
      let repaired!:()=>void;
      const repair={done:new Promise<void>(resolve=>{repaired=resolve;}),renewed:false};
      this.senderRepairs.set(p,repair);
      try {
        this.retained.set(source,track);
        await this.measureHealthPhase(p.id,'track_detach',()=>p.replaceTrack({track:null}));
        if(generation!==this.generation || this.publications.get(source)!==p || !this.desired.has(source)){
          this.stopUnownedTrack(track);return;
        }
        await this.measureHealthPhase(p.id,'track_attach',()=>p.replaceTrack({track}));
        if(repair.renewed && generation===this.generation && this.publications.get(source)===p && p.kind==='video'){
          await this.applySenderDemand(p.id,2);
        }
      } catch(error) {
        if(generation!==this.generation || this.publications.get(source)!==p)this.stopUnownedTrack(track);
        else if(!p.track)await p.replaceTrack({track});
        throw error;
      } finally {
        this.senderRepairs.delete(p);repaired();
        if(generation===this.generation && this.publications.get(source)===p && this.retained.get(source)===track)this.retained.delete(source);
      }
      return;
    }
    if(action==='restart_send_ice' && this.transports.send){
      const send=this.transports.send,iceParameters=await this.request<types.IceParameters>("restartIce",{transportId:send.id});
      if(generation===this.generation && this.transports.send===send)await this.measureHealthPhase(send.id,'restart_send_ice',()=>send.restartIce({iceParameters}));
      return;
    }
    if(action==='replace_send_transport'){
      await this.measureHealthPhase(p.id,'replace_send_transport',()=>this.replaceMediaTransport("send",generation));
      return this.publications.get(source);
    }
    return this.republishRetained(source, p, track, generation, true);
  }
  private closeHealthConsumer(id:string,c:types.Consumer) {
    this.consumers.delete(id);c.close();this.onTrackClosed?.(id);
    return this.request("closeConsumer",{consumerId:c.id});
  }
  private async repairHealthReceiver(action:ReceiverRepair,producer:ProducerEvidence,c:types.Consumer,generation:number) {
    if(action==='request_keyframe'){await this.requestVideoKeyFrame(c);return;}
    if(action==='replace_recv_transport'){
      await this.measureHealthPhase(c.id,'replace_recv_transport',()=>this.replaceMediaTransport(this.transports.receiveSlot(c.kind),generation));
      return this.consumers.get(producer.id);
    }
    if(this.successions.has(producer.id))return;
    await this.closeHealthConsumer(producer.id,c);
    if(generation!==this.generation || this.tombstones.has(producer.id))return;
    this.subscribe(producer.id,producer.connection,producer.kind);await this.subscriptions;
    return this.consumers.get(producer.id);
  }
  private pruneActivityMeters() {
    const active = new Set([...this.publications.values()].map(p => p.id));
    for(const id of [...this.videoMeters.keys(), ...this.meters.keys()])if(!active.has(id))this.releaseActivityMeters(id);
  }
  private recoveryEpoch = 0;
  private rebuildController?: AbortController;
  private recovering = false;
  private signalingUrl?: string;
  private resumeKey?: string;
  private signalCursor = 0;
  private resumingSignal = false;
  private replayingSignal = false;
  private pendingProducerCloses = new Set<string>();
  private pendingConsumerCloses = new Set<string>();
  private authorityDeadline = 0;
  private authorityDeadlineFrom(reply: {expires_in: number}) {
    return performance.now() + reply.expires_in * 1000;
  }
  private renewalTimer?: ReturnType<typeof setTimeout>;
  private renewing?: Promise<void>;
  private retained = new Map<Source, MediaStreamTrack>();
  private actions: ReadonlySet<string> = new Set<string>();
  onActions?: (actions: ReadonlySet<string>) => void;
  get grantedActions(): ReadonlySet<string> { return this.actions; }
  private setActions(actions: readonly string[]) {
    this.actions = new Set(actions);
    this.onActions?.(this.actions);
  }
  get localConnectionId(): string | undefined { return this.localConnection; }
  get restoring(): boolean { return this.recovering || this.resumingSignal; }
  private desired = new Set<Source>();
  state: State = "idle";
  onPublications?: (publications:readonly RemotePublication[])=>void;
  onParticipants?: (participants: import("./session.js").Participant[]) => void;
  onTrack?: (track: MediaStreamTrack, producerId: string, connection?: string) => void;
  onTrackClosed?: (producerId: string) => void;
  onError?: (error: Error) => void;
  onStateChange?: (state: State) => void;
  private socket?: WebSocket;
  private transports = new TransportLifecycle({
    createDevice: (caps) => this.createMediaDevice(caps),
    isCurrent: generation => generation === this.generation,
    obsoleteSetup: () => new FinchError("obsolete_activation", "Media setup superseded"),
    recordPhase: (id, phase, at, generation) => this.recordHealthPhase(id, phase, at, generation),
    request: (method, data) => this.request(method, data),
  });
  private generation = 0;
  private tombstones = new Set<string>();
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      method: string;
      data: unknown;
      timeoutMs: number;
      opId?: string;
      requeue?: () => void;
    }
  >();
  private deferredIdempotent: Array<{
    method: string;
    data: unknown;
    timeoutMs: number;
    opId: string;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  }> = [];
  private deferredPhantomReconcile = false;
  private sourceTails = new Map<Source, Promise<void>>();
  private announced=new Map<string,RemotePublication>();
  getPublications():readonly RemotePublication[]{
    const waiting=new Set([...this.successions.values()].map(next=>next.id));
    return Object.freeze([...this.announced.values()].filter(p=>!waiting.has(p.id)));
  }
  private registerPublications(rows:JoinedProducer[], replace = false){
    let changed=false;
    for(const p of rows){
      if(typeof p?.id!=='string'||this.tombstones.has(p.id)||(p.kind!=='audio'&&p.kind!=='video'))continue;
      const source:Source|undefined=p.source==='mic'||p.source==='camera'||p.source==='screen'?p.source:undefined;
      const connection=typeof p.connection==='string'?p.connection:undefined,old=this.announced.get(p.id);
      const paused=replace?Boolean(p.paused):(typeof p.paused==='boolean'?p.paused:old?.paused);
      if(old&&old.kind===p.kind&&old.source===source&&old.connection===connection&&old.paused===paused)continue;
      this.announced.set(p.id,Object.freeze(paused===undefined?{id:p.id,kind:p.kind,source,connection}:{id:p.id,kind:p.kind,source,connection,paused}));changed=true;
    }
    if(changed)this.onPublications?.(this.getPublications());
  }
  private queuePublication(p:{id:string;connection?:string;expected?:boolean}){
    if(this.tombstones.has(p.id)||(this.state==='joined'&&!this.actions.has('subscribe')))return;
    const selected=this.policySelection.has(p.id)?this.policySelection.get(p.id):p.expected!==false;
    if(!selected){this.policyPaused.add(p.id);this.buffered=this.buffered.filter(b=>b.id!==p.id);return;}
    this.policyPaused.delete(p.id);
    const kind=this.announced.get(p.id)?.kind;
    if(!this.transports.canRoute(kind))return;
    if(!this.transports.receive(kind)||this.state!=='joined'){
      if(!this.buffered.some(b=>b.id===p.id))this.buffered.push({...p,expected:true});
    }else this.subscribe(p.id,p.connection,kind);
  }
  private publications = new Map<Source, types.Producer>();
  private sourceIntents = new Map<Source, symbol>();
  private publishing = new Map<Source, Promise<MediaStreamTrack>>();
  private senderDemand=new Map<string,{revision:number;layer:number}>();
  private senderDemandTail=Promise.resolve();
  private exhaustedSubscriptions=new Set<string>();
  private policySelection=new Map<string,boolean>();
  private policyPaused=new Set<string>();
  private policyEvents=0;
  private policyStamps=new Map<string,number>();
  private renewReplyPolicy?:number;
  private forgetPolicyUntil(stamp:number){
    for(const id of this.policySelection.keys())if((this.policyStamps.get(id)??0)<=stamp){this.policySelection.delete(id);this.policyStamps.delete(id);}
    for(const id of this.policyPaused)if(this.policySelection.get(id)!==false)this.policyPaused.delete(id);
  }
  private demandRevision=0;
  private serverDemandRevision=0;
  private nextDemandRevision=0;
  private demandConfigured=false;
  private visibleDemand:LayerDemand[]=[];
  private pinnedDemand:LayerDemand[]=[];
  private clearDemandState(){
    this.demandRevision=0;
    this.serverDemandRevision=0;
    this.nextDemandRevision=0;
    this.demandConfigured=false;
    this.visibleDemand=[];
    this.pinnedDemand=[];
  }
  get receiverDemandRevision(){return this.nextDemandRevision;}
  private acknowledgeDemand(revision:number, selection?:CameraSelection){
    if(!Number.isSafeInteger(revision)||revision<=0)return;
    this.serverDemandRevision=Math.max(this.serverDemandRevision,revision);
    this.nextDemandRevision=Math.max(this.nextDemandRevision,revision);
    if(!selection||revision<=this.demandRevision)return;
    this.demandRevision=revision;
    this.demandConfigured=true;
    const live=(d:LayerDemand)=>!this.tombstones.has(d.producerId);
    this.visibleDemand=selection.visible.filter(live);
    this.pinnedDemand=(selection.pins??[]).filter(live);
  }
  private currentDemand():InitialDemand|undefined{
    if(!this.demandConfigured)return;
    return {revision:this.demandRevision,visible:this.visibleDemand,pins:this.pinnedDemand};
  }
  visibleCameraLimit=DEFAULT_VISIBLE_CAMERA_LIMIT;
  private consumers = new Map<string, types.Consumer>();
  private subscriptions = Promise.resolve();
  private buffered: { id: string; connection?: string; expected?:boolean }[] = [];
  private change(state: State) {
    this.state = state;
    this.reportStates.push({at:Date.now(),state});this.reportStates=this.reportStates.slice(-32);
    this.onStateChange?.(state);
  }
  private resetSessionState() {
    this.receiveCaption({type:'subscription',enabled:false});
    this.receiveTranscription(undefined);
    clearTimeout(this.reactionTimer);this.updateDaily(EMPTY_DAILY);
    this.sharedStage = undefined; this.visibleCameraLimit=DEFAULT_VISIBLE_CAMERA_LIMIT; this.onSharedStage?.(undefined);
    this.setActiveSpeakers([]);
    for(const timer of this.codecRetryTimers.values())clearTimeout(timer);
    this.codecRetryTimers.clear();this.codecSwitchHistory.clear();
  }
  connect(url: string) {
    return this.actionsInFlight.run('connect',url,()=>this.connectOnce(url));
  }
  private async connectOnce(url: string) {
    if (this.state !== "idle" && this.state !== "closed")
      throw new FinchError(
        "invalid_state",
        "Leave before connecting again",
      );
    this.resetSessionState();
    if(!this.recovering){this.authorityRoute=undefined;this.clearDemandState();}
    this.signalingUrl = url;
    void this.preloadMedia();
    const generation = ++this.generation;
    this.rosterSync=undefined;this.rosterCursor=0;this.rosterMembers.clear();this.rosterCount=0;clearTimeout(this.rosterSummaryTimer);this.rosterSummaryTimer=undefined;clearTimeout(this.participantsEmitTimer);this.participantsEmitTimer=undefined;this.lastParticipantsEmitAt=0;
    const socket = new WebSocket(url);
    this.socket = socket;
    if (typeof window !== "undefined") {
      if (/\bFirefox\/\d/.test(navigator.userAgent)) window.addEventListener("beforeunload", this.announceLeaving);
      window.addEventListener("pagehide", this.leaveOnPageHide);
    }
    this.bindSignalMessages(socket);
    socket.onclose = e => this.signalClosed(socket, e);
    try {
      await this.waitForSignal(socket, 10_000);
      if (this.socket !== socket || generation !== this.generation) throw new FinchError("obsolete_activation", "Connection superseded");
      this.change("connected");
    } catch (error) {
      socket.close();
      if (this.socket === socket) this.dispose();
      throw error;
    }
  }
  private bindSignalMessages(socket: WebSocket) {
    socket.onmessage = (e) => {
      if (this.socket !== socket || typeof e.data !== "string") return;
      let parsed: unknown;
      try { parsed = JSON.parse(e.data); } catch { return; }
      if (!parsed || typeof parsed !== "object") return;
      // SAFETY: WebSocket JSON messages follow the server SignalEnvelope contract.
      const m = parsed as SignalEnvelope;
      if (typeof m.seq === "number") {
        if (m.seq <= this.signalCursor) return;
        this.signalCursor = m.seq;
      }
      if (m.id !== undefined) {
        const p = this.pending.get(m.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(m.id);
        if (m.error)
          p.reject(
            authCodes.has(m.error.code)
              ? new AuthorizationError(m.error.code, m.error.message)
              : new FinchError(m.error.code, m.error.message),
          );
        else {
          if(p.method==='renew')this.renewReplyPolicy=this.policyEvents;
          p.resolve(m.result);
        }
      } else if (m.event === "authorityClosed") {
        const reason = (m.data?.reason ? closureCodes.get(m.data.reason) : undefined) ?? "authority_closed";
        if (reason !== "replacement_unavailable") this.failAuthority(new AuthorizationError(reason, "Participant Connection closed"));
      } else if(m.event==='producerDemand'){
        const d=m.data,old=this.senderDemand.get(d.producerId);
        if(!old||d.revision>old.revision){this.senderDemand.set(d.producerId,{revision:d.revision,layer:d.spatialLayer});void this.applySenderDemand(d.producerId);}
      } else if(m.event==='receiverEvicted'){
        const id=m.data.producerId,c=this.consumers.get(id);
        const pending=this.subscriptionAttempts.get(id);if(pending)pending.evicted=true;
        if(c){this.health.forgetPath(c.id);this.consumers.delete(id);if(c.kind==='audio')this.retireAudio(id,c,Boolean(m.data.replacing));else c.close();this.onTrackClosed?.(id);}
      } else if(m.event==='receiverPolicy'){
        const {producerId,selected,connection}=m.data;
        this.clearEvictionTimer(producerId);
        this.policySelection.set(producerId,selected);
        this.policyStamps.set(producerId,++this.policyEvents);
        if(selected){
          this.policyPaused.delete(producerId);
          const c=this.consumers.get(producerId);
          this.health.demandChanged(producerId,true,c?.id);
          if(c)c.track.enabled=true;
          else this.queuePublication({id:producerId,connection,expected:true});
        }else{
          this.policyPaused.add(producerId);this.buffered=this.buffered.filter(p=>p.id!==producerId);
          const c=this.consumers.get(producerId);
          this.health.demandChanged(producerId,false,c?.id);
          if(c){if(c.kind==='audio')c.track.enabled=false;else {c.close();this.consumers.delete(producerId);this.onTrackClosed?.(producerId);}}
        }
      } else if (m.event === "producer") {
        const {id,replaces}=m.data;
        if(replaces!==undefined&&!this.tombstones.has(id)){
          const waiting=this.successorOf(replaces);
          if(waiting){
            const unseen=this.consumers.get(replaces);
            this.awaitSuccessor(waiting[0],id,waiting[1].closed);
            this.forgetProducer(replaces);
            if(unseen)void this.request("closeConsumer",{consumerId:unseen.id}).catch(()=>{});
          }else if(this.consumers.has(replaces))this.awaitSuccessor(replaces,id);
          else this.forgetProducer(replaces);
        }
        this.registerPublications([m.data]);
        this.queuePublication(m.data);
      } else if(m.event==='lobbyChanged'){
        this.onLobbyChanged?.();
      } else if(m.event==='lobbyWake'){
        if(this.lobbyWake)this.lobbyWake(); else this.lobbyWakePending=true;
      } else if(m.event==='roleChanged'){
        if(this.admission)this.updateAdmission({...this.admission,role:m.data.role});
      } else if (m.event === "chat") {
        if(!this.daily.messages.some(row=>row.id===m.data.id))this.updateDaily({messages:[...this.daily.messages,m.data].slice(-100)});
      } else if (m.event === "transcription") {this.receiveTranscription(m.data);
      } else if (m.event === "caption") {this.receiveCaption(m.data);
      } else if (m.event === "roomDataChanged") {void this.roomData.sync().catch(e=>this.reportError(toError(e)));
      } else if (m.event === "dailyActivity") {this.updateDaily(m.data);
      } else if (m.event === "hands") {this.updateDaily({hands:m.data});
      } else if (m.event === "reaction") {this.receiveReaction(m.data);
      } else if (m.event === "sharedStage") {
        this.applySharedStage(m.data);
      } else if (m.event === "rosterDelta") {
        if(this.rosterSync){this.rosterDirty=true;return;}
        if(!this.applyRosterDelta(m.data))this.kickRosterSync();
      } else if (m.event === "rosterSummary") {
        const d=m.data??{};
        const setCount=()=>{if(typeof d.count==='number'&&Number.isSafeInteger(d.count)&&d.count>=0)this.rosterCount=d.count;};
        setCount();
        if(this.rosterSync){this.rosterDirty=true;return;}
        let gap=false;
        for(const r of (Array.isArray(d.recent)?d.recent:[]))if(!this.applyRosterDelta(r)){gap=true;break;}
        setCount();
        if(gap||(typeof d.cursor==='number'&&d.cursor>this.rosterCursor))this.kickRosterSync();
      } else if (m.event === "participants") {
        this.onParticipants?.(m.data);
      } else if(m.event==='consumerLayers'){
        this.syncDecoderLayer(m.data);
      } else if (m.event === "producerPaused" || m.event === "producerResumed") {
        const entry = this.announced.get(m.data.id), paused = typeof m.data.paused === "boolean" ? m.data.paused : m.event === "producerPaused";
        if (entry && entry.paused !== paused) { this.announced.set(m.data.id, Object.freeze({...entry, paused})); this.onPublications?.(this.getPublications()); }
      } else if (m.event === "producerClosed") {
        const succession=this.successions.get(m.data.id);
        if(succession)succession.closed=true;else this.forgetProducer(m.data.id);
      } else if (m.event === "roomCodecs") {
        if (Array.isArray(m.data?.video)) this.applyRoomCodecs(m.data.video, this.generation, true);
      } else if (m.event === "activeSpeakers") { this.setActiveSpeakers(m.data?.speakers); }
    };
  }
  private waitForSignal(socket: WebSocket, timeout: number) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        socket.removeEventListener("open", opened);
        socket.removeEventListener("error", failed);
        socket.removeEventListener("close", failed);
        if (error) reject(error);
        else resolve();
      };
      const opened = () => finish();
      const failed = () => finish(new FinchError("connection_failed", "Signaling connection failed"));
      const timer = setTimeout(() => finish(new FinchError("connection_timeout", "Signaling connection timed out")), timeout);
      socket.addEventListener("open", opened);
      socket.addEventListener("error", failed);
      socket.addEventListener("close", failed);
    });
  }
  private signalClosed(socket: WebSocket, event: CloseEvent) {
    if (this.socket !== socket || this.resumingSignal) return;
    this.lastCloseReason = closureCodes.get(event.reason) ?? "socket_closed";
    const authorityError = event.code === 4003
      ? new AuthorizationError(closureCodes.get(event.reason) ?? "authority_closed", "Participant Connection closed")
      : undefined;
    if (authorityError && authorityError.code !== "replacement_unavailable") {
      this.failAuthority(authorityError);
      return;
    }
    if (this.options.recovery && !this.recovering) {
      const sources = [...this.desired].filter(source => source !== "screen");
      const goingAway = event.code === 1001 && event.reason === "gateway_shutdown";
      if (this.state === "joined" && this.resumeKey && !goingAway && event.code !== 4003 && event.code !== 4008 &&
          event.reason !== "worker_replaced") {
        void this.resumeSignal(sources);
      } else {
        this.rebuild = this.recover(sources, event.reason === "replacement_unavailable");
      }
    } else this.dispose(authorityError);
  }
  private failAuthority(error: AuthorizationError) {
    this.rebuildController?.abort(error);
    this.desired.clear();
    this.clearMuteState();
    this.clearDemandState();
    this.socket?.close(4003, "authority_closed");
    this.dispose(error);
    this.setRecovery("authority_required");
    this.reportError(error);
  }
  private async resumeSignal(sources: Source[]) {
    const epoch = this.recoveryEpoch, key = this.resumeKey!;
    this.resumingSignal = true;
    const wasRenewing = !!this.renewing;
    clearTimeout(this.renewalTimer);
    this.suspendPendingForResume(new FinchError("connection_closed", "Signaling interrupted"));
    this.setRecovery("recovering");
    const deadline = Date.now() + 65_000;
    try {
      for (let attempt = 0; epoch === this.recoveryEpoch && Date.now() < deadline; attempt++) {
        const remaining = () => Math.max(0, deadline - Date.now());
        const baseBackoff = 250 * 2 ** Math.min(attempt, 4);
        const jittered = Math.floor(baseBackoff * (0.5 + Math.random() * 0.5));
        await new Promise(resolve => setTimeout(resolve, Math.min(remaining(), jittered)));
        if (epoch !== this.recoveryEpoch || !remaining()) break;
        let socket: WebSocket | undefined;
        this.replayingSignal = false;
        this.suspendPendingForResume(new FinchError("connection_closed", "Signaling interrupted"));
        try {
          socket = this.socket = new WebSocket(this.signalingUrl!);
          this.bindSignalMessages(socket);
          await this.waitForSignal(socket, Math.min(5_000, remaining()));
          if (epoch !== this.recoveryEpoch) return;
          await this.sendSignalRequest("resumeSignal", {key, cursor: this.signalCursor}, Math.min(5_000, remaining()));
          if (epoch !== this.recoveryEpoch) return;
          const onReplayClose = () => {
            if (this.socket !== socket) return;
            this.replayingSignal = false;
            this.suspendPendingForResume(new FinchError("connection_closed", "Signaling interrupted during replay"));
          };
          socket.onclose = onReplayClose;
          const protectedProducers = new Set<string>();
          const protectedConsumers = new Set<string>();
          const protectedTransports = new Set<string>();
          this.replayingSignal = true;
          const replayed = this.deferredIdempotent.splice(0);
          if (replayed.length) {
            if (!this.receiveCapsSent && replayed.some(item => item.method === "consume")) {
              void this.sendSignalRequest("setReceiveCapabilities", {rtpCapabilities: this.receiveCapabilities()}, Math.min(5_000, remaining())).catch(() => {});
            }
            const settled = replayed.map(item => this.resendDeferredRequest(item, Math.min(item.timeoutMs, Math.max(1000, remaining()))).then(res => {
              const resId = typeof res === "object" && res !== null && "id" in res && typeof res.id === "string" ? res.id : undefined;
              if (item.method === "produce" && resId !== undefined) protectedProducers.add(resId);
              if (item.method === "consume" && resId !== undefined) protectedConsumers.add(resId);
              if (item.method === "createTransport" && resId !== undefined) protectedTransports.add(resId);
            }).catch(() => {}));
            await Promise.allSettled(settled);
            if (epoch !== this.recoveryEpoch || socket.readyState !== WebSocket.OPEN) continue;
          }
          await this.reconcileInventory(epoch, protectedProducers, protectedConsumers, protectedTransports, Math.min(5_000, remaining()), true);
          if (epoch !== this.recoveryEpoch || socket.readyState !== WebSocket.OPEN) continue;
          this.resumingSignal = this.replayingSignal = false;
          socket.onclose = event => this.signalClosed(socket!, event);
          this.setRecovery(undefined);
          void this.syncReceiveCapabilities(this.generation, true);
          this.scheduleRenewal(this.authorityDeadline, wasRenewing ? 1 : undefined);
          return;
        } catch (error) {
          this.replayingSignal = false;
          this.suspendPendingForResume(error instanceof Error ? error : new FinchError("connection_closed", "Signaling interrupted"));
          socket?.close();
          if (error instanceof FinchError && error.code === "resume_unavailable") break;
        }
      }
    } finally {
      if (epoch === this.recoveryEpoch) {
        this.resumingSignal = this.replayingSignal = false;
        if (this.socket?.readyState !== WebSocket.OPEN || !this.socket.onclose) this.rebuild = this.recover(sources, false);
      }
      this.resumeSettled?.();
    }
  }
  private async reconcileInventory(
    epoch = this.recoveryEpoch,
    protectedProducers: ReadonlySet<string> = new Set(),
    protectedConsumers: ReadonlySet<string> = new Set(),
    protectedTransports: ReadonlySet<string> = new Set(),
    timeoutMs = 5_000,
    allowDuringResume = false,
  ) {
    if (!allowDuringResume && this.resumingSignal) return;
    if (epoch !== this.recoveryEpoch || this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.pendingSubscriptions.size) {
      await Promise.race([
        this.subscriptions.catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 250)),
      ]);
      if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch || this.socket?.readyState !== WebSocket.OPEN) return;
    }
    const inventory = await this.sendSignalRequest<MediaInventory>("mediaInventory", {}, timeoutMs);
    if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch) return;
    const ownedProducer = (producerId: string) =>
      (protectedProducers.has(producerId) && !this.pendingProducerCloses.has(producerId)) || this.outgoingScreen?.id === producerId || [...this.publications.values()].some(p => p.id === producerId);
    const liveProducers = new Map(inventory.producers.map(p => [p.id, p.source]));
    for (const producerId of new Set([...this.pendingProducerCloses, ...liveProducers.keys()])) {
      if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch) return;
      if (!ownedProducer(producerId) && liveProducers.has(producerId)) {
        const source = liveProducers.get(producerId);
        if (this.pendingProducerCloses.has(producerId) || (source ? !this.sourceTails.has(source) : this.sourceTails.size === 0)) {
          try {
            await this.sendSignalRequest("closeProducer", {producerId}, timeoutMs);
            this.pendingProducerCloses.delete(producerId);
          } catch {}
        } else {
          this.deferredPhantomReconcile = true;
        }
      } else {
        this.pendingProducerCloses.delete(producerId);
      }
    }
    const ownedConsumer = (consumerId: string) => protectedConsumers.has(consumerId) || this.retiredAudio.has(consumerId) ||
      [...this.consumers.values()].some(c => c.id === consumerId);
    const liveConsumers = new Map<string, string>(
      inventory.consumers.map(c => [c.id, c.producerId]),
    );
    for (const consumerId of new Set([...this.pendingConsumerCloses, ...liveConsumers.keys()])) {
      if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch) return;
      const producerId = liveConsumers.get(consumerId);
      const queued = this.pendingConsumerCloses.has(consumerId);
      const inFlightSub = producerId !== undefined && this.pendingSubscriptions.has(producerId);
      if (!liveConsumers.has(consumerId) || ownedConsumer(consumerId)) {
        this.pendingConsumerCloses.delete(consumerId);
      } else if (queued || !inFlightSub) {
        try {
          await this.sendSignalRequest("closeConsumer", {consumerId}, timeoutMs);
          this.pendingConsumerCloses.delete(consumerId);
        } catch {
          if (!queued && epoch === this.recoveryEpoch && this.resumeKey) this.pendingConsumerCloses.add(consumerId);
        }
      }
    }
    const creatingTransport = [...this.pending.values()].some(p => p.method === "createTransport")
      || this.deferredIdempotent.some(p => p.method === "createTransport");
    if (!creatingTransport && Array.isArray(inventory.transports)) {
      const ownedTransports = new Set([
        ...this.transports.all().filter((t): t is types.Transport => !!t).map(t => t.id),
        ...protectedTransports,
      ]);
      for (const tx of inventory.transports) {
        if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch) return;
        if (!ownedTransports.has(tx.id)) {
          await this.sendSignalRequest("closeTransport", {transportId: tx.id}, timeoutMs).catch(() => {});
        }
      }
    }
    if ((!allowDuringResume && this.resumingSignal) || epoch !== this.recoveryEpoch) return;
    await this.syncMuteState(allowDuringResume, allowDuringResume, timeoutMs);
  }
  private get currentState(): State {
    return this.state;
  }
  private resendDeferredRequest(
    item: Call["deferredIdempotent"][number],
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      this.deferredIdempotent.push(item);
      return Promise.resolve(undefined);
    }
    const id = ++this.sequence;
    const epoch = this.recoveryEpoch;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new FinchError("request_timeout", `${item.method} timed out`);
        this.rememberReportError(err);
        item.reject(err);
        reject(err);
        if (!this.resumingSignal && epoch === this.recoveryEpoch) {
          void this.reconcileInventory(epoch).catch(() => {});
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: value => { item.resolve(value); resolve(value); },
        reject: error => { this.rememberReportError(error); item.reject(error); reject(error); },
        requeue: () => { this.deferredIdempotent.push(item); resolve(undefined); },
        timer,
        method: item.method,
        data: item.data,
        timeoutMs: item.timeoutMs,
        opId: item.opId,
      });
      this.socket!.send(JSON.stringify({ id, method: item.method, opId: item.opId, data: item.data }));
    });
  }
  private request<T = unknown>(method: string, data: unknown = {},timeoutMs?:number, actionId?:string): Promise<T> {
    const replayable = method === 'consume' || method === 'connectTransport' || method === 'resume' || method === 'produce' || method === 'closeProducer';
    if (this.resumingSignal && !(this.replayingSignal && replayable && this.socket?.readyState === WebSocket.OPEN)){
      const publishing = method === 'produce' || method === 'closeProducer' || (typeof data === 'object' && data !== null && 'transportId' in data && data.transportId === this.transports.send?.id);
      if (replayable && !publishing && this.resumeKey && typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return new Promise<T>((resolve, reject) => {
          // SAFETY: Server JSON-RPC response payload for this request id matches the caller's expected method reply shape.
          this.deferredIdempotent.push({method, data, timeoutMs: timeoutMs ?? this.options.requestTimeoutMs ?? 10000, opId: crypto.randomUUID(), resolve: value => resolve(value as T), reject});
        });
      }
      const error=new FinchError("not_connected", "Connect first");this.rememberReportError(error);return Promise.reject(error);
    }
    const idempotent = this.resumeKey && (replayable || method === 'createTransport' || method === 'closeTransport' || method === 'closeConsumer');
    const opId = actionId ?? (idempotent && typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : undefined);
    return this.sendSignalRequest<T>(method, data, timeoutMs??this.options.requestTimeoutMs??10000, opId);
  }
  private sendSignalRequest<T = unknown>(method: string, data: unknown, timeoutMs: number, opId?: string): Promise<T> {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      const error=new FinchError("not_connected", "Connect first");this.rememberReportError(error);return Promise.reject(error);
    }
    const id = ++this.sequence;
    const epoch = this.recoveryEpoch;
    return this.measureHealthPhase<T>(String(id),`signal:${method}`,()=>new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FinchError("request_timeout", `${method} timed out`));
        if (opId && !this.resumingSignal && epoch === this.recoveryEpoch) {
          void this.reconcileInventory(epoch).catch(() => {});
        }
      }, timeoutMs);
      // SAFETY: Server JSON-RPC response payload for this request id matches the caller's expected method reply shape.
      this.pending.set(id, { resolve: value => resolve(value as T), reject:(error:Error)=>{this.rememberReportError(error);reject(error);}, timer, method, data, timeoutMs, opId });
      this.socket!.send(JSON.stringify(opId ? { id, method, opId, data } : { id, method, data }));
    }));
  }
  private queueSenderChange(run:()=>Promise<void>):Promise<void>{
    const change=this.senderDemandTail.then(run);
    this.senderDemandTail=change.catch(()=>{});
    return change;
  }
  private senderLayer(p:types.Producer){return p.paused?NOBODY_WATCHING:this.senderDemand.get(p.id)?.layer;}
  private senderRetries=new Map<string,ReturnType<typeof setTimeout>>();
  private applySenderDemand(id:string,fallback?:number,attempt=0):Promise<void>{
    const generation=this.generation;
    return this.queueSenderChange(async()=>{
      if(generation!==this.generation)return;
      clearTimeout(this.senderRetries.get(id));this.senderRetries.delete(id);
      const p=[...this.publications.values()].find(p=>p.id===id),layer=p&&(this.senderLayer(p)??fallback);
      if(!p||p.kind!=='video'||p.closed||layer===undefined)return;
      try{await applyVideoSenderDemand(p,layer);}
      catch{
        if(generation!==this.generation||p.closed)return;
        const timer=setTimeout(()=>{void this.applySenderDemand(id,fallback,attempt+1);},SENDER_RETRY_MS[Math.min(attempt,SENDER_RETRY_MS.length-1)]);
        unrefTimer(timer);
        this.senderRetries.set(id,timer);
      }
    }).catch(()=>{});
  }
  async setReceiverDemand(revision:number,selection:CameraSelection){
    const generation=this.generation;
    const snapshot={visible:selection.visible.map(d=>({...d})),pins:(selection.pins??[]).map(d=>({...d}))};
    if(Number.isSafeInteger(revision)&&revision>0&&this.socket?.readyState===WebSocket.OPEN&&!this.resumingSignal){
      this.nextDemandRevision=Math.max(this.nextDemandRevision,revision);
    }
    const result=await this.request<{revision:number}>('setReceiverDemand',{revision,...snapshot});
    if(generation!==this.generation)throw new FinchError('obsolete_activation','Receiver demand superseded');
    this.acknowledgeDemand(result.revision,result.revision===revision?snapshot:undefined);
    return result;
  }
  private lobbyWake?: () => void;
  private lobbyWakePending = false;
  setPins(pins:LayerDemand[]){return this.setReceiverDemand(this.nextDemandRevision+1,{visible:this.visibleDemand,pins});}
  join(options: JoinGrant & { initialReceiverDemand?:InitialDemand }) {
    return this.actionsInFlight.run('join',options,()=>this.joinOnce(options));
  }
  private async joinOnce(options: JoinGrant & { initialReceiverDemand?:InitialDemand }) {
    options={...options};
    if (this.state !== "connected")
      throw new FinchError("invalid_state", "Connect before joining");
    this.setActiveSpeakers([]);
    if(options.session !== undefined && (!options.session || !Number.isInteger(options.incarnation) || options.incarnation<1 || options.incarnation>2147483647))throw new AuthorizationError('scope_mismatch','Invalid session identity');
    if(this.recovering)this.validateRecoveryGrant(options);
    else this.authorityRoute=Object.freeze({project:options.project,room:options.room,session:options.session,incarnation:options.incarnation});
    const initial=options.initialReceiverDemand;
    const initialDemand=initial?{revision:initial.revision,visible:initial.visible.map(d=>({...d})),pins:(initial.pins??[]).map(d=>({...d}))}:undefined;
    const generation = this.generation, rebuilding = this.recovering;
    if (!rebuilding) { this.rebuild = undefined; this.joiningDemand = initialDemand; }
    const check = () => {
      if (generation !== this.generation) throw new FinchError("obsolete_activation", "Join superseded");
    };
    try {
      const waitLobby = async () => {
        for(;options.lobbyProtocol===1;){
          check();
          this.lobbyWakePending=false;
          try{this.updateAdmission(await this.request<AdmissionState>('enterLobby',options));}
          catch(error){if(error instanceof FinchError && error.code==='lobby_denied')this.updateAdmission({status:'denied',role:this.admission?.role??'guest'});throw error;}
          if(this.admission?.status==='admitted')break;
          if(this.lobbyWakePending){this.lobbyWakePending=false;continue;}
          await new Promise<void>(resolve=>{
            const wake=()=>{done();};
            const timer=setTimeout(()=>done(),3000);
            const done=()=>{clearTimeout(timer);if(this.lobbyWake===wake)this.lobbyWake=undefined;resolve();};
            this.lobbyWake=wake;
          });
        }
      };
      const preAdmitted = options.admission;
      if (options.lobbyProtocol === 1 && preAdmitted?.status === 'admitted') {
        this.updateAdmission(preAdmitted);
      } else {
        await waitLobby();
      }
      let preloadTimer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([this.preloadMedia(), new Promise<void>(r => { preloadTimer = setTimeout(r, 200); })]); }
      catch {} finally { clearTimeout(preloadTimer); }
      check();
      let deadline=performance.now()+3000;
      const eagerTransports = this.detectedHandlerName
        ? (this.detectedHandlerName === 'Firefox120' ? ['send', 'recv', 'recv-audio'] : ['send', 'recv'])
        : undefined;
      let joined!:JoinedPayload,joinedDeadline=0;
      let attempt=0;
      for(;;){
        check();
        try{
          const joinPayload:JoinRequestPayload={...options,protocol:1,receiverDemandProtocol:1,codecNegotiation:1,producerReplacement:1,inlineRoster:true,demandPause:1};
          const knownCaps=this.preloadedDevice?.key??this.routerCaps;
          if(knownCaps)joinPayload.knownRtpCapabilities=fingerprintText(knownCaps);
          if(initialDemand)joinPayload.initialReceiverDemand=initialDemand;
          if(eagerTransports)joinPayload.eagerTransports=eagerTransports;
          if(this.options.recovery)joinPayload.signalingContinuity=1;
          joined=await this.request<JoinedPayload>("join",joinPayload,Math.max(1,deadline-performance.now()));joinedDeadline=this.authorityDeadlineFrom(joined);
          this.fillCapabilities(joined,knownCaps);break;
        }
        catch(e){
          if(e instanceof FinchError&&e.code==='lobby_waiting'&&options.lobbyProtocol===1){
            await waitLobby();
            deadline = performance.now() + 3000;
            continue;
          }
          if(e instanceof FinchError&&e.code==='request_timeout')throw new FinchError('join_budget_exceeded','Room admission exceeded the 3 second join budget');
          if(!(e instanceof FinchError)||!['room_busy','metering_unavailable'].includes(e.code))throw e;
          const remaining=deadline-performance.now();
          if(remaining<=0)throw new FinchError('join_budget_exceeded','Room admission exceeded the 3 second join budget');
          await new Promise(r=>setTimeout(r,Math.min(remaining,Math.min(200,50*2**Math.min(attempt++,3))*(0.5+Math.random()*0.5))));
          if(performance.now()>=deadline)throw new FinchError('join_budget_exceeded','Room admission exceeded the 3 second join budget');
        }
      }
      check();
      if(options.session !== undefined && (joined.session!==options.session || joined.incarnation!==options.incarnation))
        throw new AuthorizationError('scope_mismatch','Gateway selected a different session incarnation');
      if(joined.relayUnavailable===true && this.options.iceTransportPolicy==="relay" && joined.actions?.length!==0)
        throw new FinchError("turn_unavailable","TURN authority unavailable");
      this.resumeKey = typeof joined.signalingResumeKey === "string" ? joined.signalingResumeKey : undefined;
      const opus = joined.rtpCapabilities?.codecs?.find(codec => codec.mimeType.toLowerCase() === 'audio/opus');
      this.gatewayPtime = opus?.parameters?.ptime === 60 ? 60 : 40;
      this.producerReplacement = joined.producerReplacement === 1;
      this.receiveCapsSent = false; this.receiveCapsStored = false; this.serverStoresCaps = joined.storesReceiveCapabilities === true;
      this.healthEvidence = new HealthEvidence(); this.healthRead = undefined; this.applyRoomCodecs(joined.roomVideoCodecs, generation, false);
      this.receiveTranscription(joined.transcription);
      this.updateDaily({...joined.daily,reactions:[]});
      if(joined.session)this.authorityRoute=Object.freeze({project:options.project,room:options.room,session:joined.session,incarnation:joined.incarnation});
      const accepted=joined.receiverDemandRevision??0;
      this.acknowledgeDemand(accepted,initialDemand?.revision===accepted?initialDemand:undefined);
      let budgetTimer:ReturnType<typeof setTimeout>|undefined;
      try{
        await Promise.race([this.prepareMedia(joined,generation,initialDemand),new Promise<never>((_,reject)=>{budgetTimer=setTimeout(()=>reject(new FinchError('join_budget_exceeded','Join preparation exceeded the 3 second budget')),Math.max(0,deadline-performance.now()));})]);
      }catch(error){
        if(!(error instanceof FinchError&&error.code==='join_budget_exceeded'&&this.currentState==='joined'&&generation===this.generation))throw error;
      }finally{clearTimeout(budgetTimer);}
      if(performance.now()>deadline&&this.currentState!=='joined')throw new FinchError('join_budget_exceeded','Join exceeded the 3 second budget');
      check();
      this.scheduleRenewal(joinedDeadline);
      while (!rebuilding && this.resumingSignal) {
        await new Promise<void>(resolve => { this.resumeSettled = resolve; });
        check();
      }
    } catch (e) {
      if (generation === this.generation) { this.socket?.close(); this.dispose(); }
      else if (!rebuilding && this.rebuild) {
        const failure = await this.rebuild;
        if (!failure) return;
        throw failure;
      }
      throw e;
    } finally {
      if (!rebuilding) this.joiningDemand = undefined;
    }
  }
  private async prepareMedia(joined: JoinedPayload, generation: number, initialDemand?: {revision: number; visible: LayerDemand[]; pins: LayerDemand[]}) {
    const check = () => {
      if (generation !== this.generation) throw new FinchError("obsolete_activation", "Media setup superseded");
    };
    check();
    this.roomData.reset();
    const roomDataSync = joined.actions?.includes("read_data") ? this.roomData.sync() : Promise.resolve();
    this.registerPublications(joined.producers??[],true);
    if(typeof joined.maxVisibleCameras==='number'&&Number.isSafeInteger(joined.maxVisibleCameras)&&joined.maxVisibleCameras>=1&&joined.maxVisibleCameras<=49)this.visibleCameraLimit=joined.maxVisibleCameras;
    this.applySharedStage(joined.sharedStage);
    this.setActions(joined.actions ?? ["publish_audio","publish_video","publish_screen","subscribe"]);
    const ice = {iceServers:this.renewalIceServers(joined.iceServers??[]), iceTransportPolicy:this.options.iceTransportPolicy};
    this.localConnection=joined.connection;
    if(this.actions.size===0){
      this.transports.ice=ice;
      await Promise.all([this.trackRosterSize(joined), roomDataSync]);
      check();this.buffered=[];this.change('joined');return;
    }
    await Promise.all([
      this.transports.prepare(joined,this.actions,ice,generation),
      this.trackRosterSize(joined),
      roomDataSync,
    ]);
    check();
    void this.syncReceiveCapabilities(generation,true);
    if(this.actions.has('subscribe')){
      const pending=this.currentDemand()??initialDemand;
      if(pending&&this.serverDemandRevision<pending.revision)await this.setReceiverDemand(pending.revision,pending);
    }
    check();this.change("joined");
    const startup=[...(joined.producers??[]),...this.buffered];this.buffered=[];
    for(const p of startup){
      if(this.demandConfigured&&this.policySelection.get(p.id)!==true&&this.announced.get(p.id)?.kind==='video'&&this.announced.get(p.id)?.source!=='screen'&&![...this.visibleDemand,...this.pinnedDemand].some(d=>d.producerId===p.id))continue;
      this.queuePublication(p);
    }
    await this.subscriptions;
    if(generation!==this.generation)return;
    this.health.start(generation);
  }
  private sendReplacement?:Promise<unknown>;
  private async replaceMediaTransport(slot:TransportSlot, generation:number) {
    let replaced!:(value?:unknown)=>void;
    if(slot==='send'){const pending=new Promise(resolve=>{replaced=resolve;});this.sendReplacement=pending;void pending.then(()=>{if(this.sendReplacement===pending)this.sendReplacement=undefined;});}
    if(this.renewing){
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.renewing.catch(()=>{}),
        new Promise<void>(resolve=>{ timer = setTimeout(resolve, 10_000); }),
      ]).finally(()=>clearTimeout(timer));
      if(generation!==this.generation||this.state!=='joined'){replaced?.();return;}
    }
    const transport=await this.transports.replace(slot,generation,retired=>{
      if(slot==='send'){
        for(const [source,p] of this.publications){if(p.track)this.retained.set(source,p.track);p.close();}
        this.publications.clear();
        return false;
      }
      const held=new Set<types.Consumer>();
      const owns=(kind?:string)=>this.transports.receiveSlot(kind)===slot;
      for(const [id,c] of this.consumers){
        if(!owns(c.kind))continue;
        if(this.successions.has(id)&&!c.closed){
          held.add(c);
          c.observer.once('close',()=>{held.delete(c);if(!held.size)retired.close();});
          continue;
        }
        c.close();this.consumers.delete(id);this.onTrackClosed?.(id);
      }
      if(owns('audio'))this.closeRetiredAudio();
      for(const id of this.pendingSubscriptions.keys()){
        if(owns(this.announced.get(id)?.kind)){this.pendingSubscriptions.delete(id);this.subscriptionAttempts.delete(id);}
      }
      for(const id of Array.from(this.evictionTimers.keys()))if(owns(this.announced.get(id)?.kind))this.clearEvictionTimer(id);
      if(owns('audio')&&owns('video'))this.subscriptions=Promise.resolve();
      return held.size>0;
    }).finally(()=>replaced?.());
    if(!transport||generation!==this.generation)return;
    if(slot==='send'){
      for(const source of Array.from(this.retained.keys()))if(this.desired.has(source))await this.republishSource(source);
    }else{
      const evidence=await this.readHealthEvidence();
      if(generation!==this.generation)return;
      for(const p of evidence.producers)if(p.connection!==evidence.connection&&!this.tombstones.has(p.id)&&this.transports.receive(p.kind)===transport)this.subscribe(p.id,p.connection,p.kind);
      await this.subscriptions;
    }
  }
  private scheduleRenewal(authorityDeadline: number, retryDelay?: number) {
    clearTimeout(this.renewalTimer);
    if (!this.options.recovery || !authorityDeadline) return;
    this.authorityDeadline = authorityDeadline;
    if (this.resumingSignal) return;
    const remaining = authorityDeadline - performance.now();
    const advance = this.resumeKey ? 80_000 : 30_000;
    const delay = retryDelay ?? remaining - Math.min(advance, remaining / 2) - Math.random()*Math.min(10000, remaining / 4);
    this.renewalTimer = setTimeout(() => {
      void this.renew().catch(error => {
        if (this.state !== "joined" || this.resumingSignal) return;
        if (error instanceof AuthorizationError && !["replacement_unavailable", "grant_replayed"].includes(error.code)) {
          this.failAuthority(error);
        } else if (this.resumeKey && this.authorityDeadline > performance.now()) {
          this.rememberReportError(error);
          this.scheduleRenewal(this.authorityDeadline, Math.min(4000, Math.max(250, (retryDelay ?? 125) * 2)));
        } else if (!this.isRelayRefreshFailure(error)) {
          this.setRecovery("authority_required");
          this.reportError(error);
        }
      });
    }, Math.max(1, delay));
  }
  renew(): Promise<void> {
    if (this.renewing) return this.renewing;
    const work = this.renewAuthority();
    this.renewing = work;
    void work.finally(() => { if (this.renewing === work) this.renewing = undefined; }).catch(() => {});
    return work;
  }
  private renewalController?: AbortController;
  private async freshRenewalGrant(freshGrant: (reason: "renew", signal: AbortSignal) => Promise<JoinGrant>): Promise<JoinGrant> {
    const controller = this.renewalController = new AbortController(), {signal} = controller;
    const timer = setTimeout(() => controller.abort(new FinchError("request_timeout", "Fresh grant timed out")), RENEWAL_GRANT_TIMEOUT_MS);
    const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    try {
      return await Promise.race([freshGrant("renew", signal), stopped]);
    } finally {
      clearTimeout(timer);
      if (this.renewalController === controller) this.renewalController = undefined;
    }
  }
  private async renewAuthority() {
    if (this.state !== "joined" || !this.options.recovery)
      throw new FinchError("invalid_state", "Joined call and fresh-grant callback required");
    const generation = this.generation;
    let renewed!: MediaRenewalReply & {roomVideoCodecs?: string[]};
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const grant = await this.freshRenewalGrant(this.options.recovery.freshGrant);
        if (generation !== this.generation) return;
        this.validateRecoveryGrant(grant);
        this.renewReplyPolicy=undefined;
        renewed = await this.request<MediaRenewalReply & {roomVideoCodecs?: string[]}>("renew", {token:grant.token,knownRtpCapabilities:this.routerCaps&&fingerprintText(this.routerCaps)});
        this.fillCapabilities(renewed,this.routerCaps);
        break;
      } catch (error) {
        if (generation !== this.generation) return;
        if (error instanceof AuthorizationError && error.code === 'scope_mismatch') {
          this.failAuthority(error);
        }
        if (error instanceof AuthorizationError || attempt === 1) throw error;
      }
    }
    if (generation !== this.generation) return;
    const replyPolicy=this.renewReplyPolicy??this.policyEvents;
    this.renewReplyPolicy=undefined;
    const renewedDeadline = this.authorityDeadlineFrom(renewed);
    this.authorityDeadline = renewedDeadline;
    this.applyRoomCodecs(renewed.roomVideoCodecs, generation, true);
    this.exhaustedSubscriptions.clear();this.subscriptionEvictions.clear();
    await renewMedia(renewed,{
      isCurrent:()=>generation===this.generation,
      applyActions:actions=>this.applyRenewedActions(actions),
      transports:this.transports,
      selectIceServers:iceServers=>this.renewalIceServers(iceServers),
      senderRepairs:()=>this.senderRepairs.values(),
      restartIce:transportId=>this.request<types.IceParameters>('restartIce',{transportId}),
      selectionFailed:()=>new FinchError('ice_refresh_failed','Fresh relay path not selected'),
      expand:reply=>this.transports.expand(reply,this.actions,generation,async()=>{
        await this.syncReceiveCapabilities(generation,true); if(generation!==this.generation)return;
        this.health.clearSubscriptions();this.forgetPolicyUntil(replyPolicy);this.registerPublications(reply.producers??[],true);
        const listed=new Set((reply.producers??[]).map(p=>p.id)),waiting=this.buffered.filter(p=>!listed.has(p.id));this.buffered=[];
        for(const p of [...(reply.producers??[]),...waiting])this.queuePublication(p);
        await this.subscriptions;
      }),
      restoreSubscriptions:async reply=>{
        this.forgetPolicyUntil(replyPolicy);this.exhaustedSubscriptions.clear();this.subscriptionEvictions.clear();this.clearEvictionTimers();
        this.registerPublications(reply.producers??[],true);
        for(const p of reply.producers??[])this.queuePublication(p);
        await this.subscriptions;
      },
      schedule:()=>this.scheduleRenewal(renewedDeadline),
      close:error=>{
        if (this.resumeKey) return;
        const socket=this.socket;
        socket?.close();
        if(!socket || !this.isRelayRefreshFailure(error))this.dispose();
      },
      reportError:error=>{
        if (this.resumeKey) this.scheduleRenewal(this.authorityDeadline, 250);
        else this.reportError(error);
      },
    });
    if (generation === this.generation && this.state === "joined") await this.syncMuteState(true);
  }
  private applyRenewedActions(actions:string[]) {
    clearTimeout(this.renewalTimer);
    for (const source of this.publications.keys()) this.sourceIntents.delete(source);
    const subscribed=this.actions.has("subscribe");
    this.setActions(actions);
    for (const source of Array.from(this.desired)) {
      const action = source === "mic" ? "publish_audio" : source === "screen" ? "publish_screen" : "publish_video";
      if (this.actions.has(action) && (source !== "camera" || this.actions.has("publish_screen"))) continue;
      this.desired.delete(source);this.sourceIntents.delete(source);this.publishing.delete(source);
      const p=this.publications.get(source);this.publications.delete(source);p?.close();p?.track?.stop();
      this.retained.get(source)?.stop();this.retained.delete(source);
      if(source!=='screen')this.releaseProcessing(source);
    }
    if (!this.actions.has("subscribe")) {
      this.buffered=[];this.policySelection.clear();this.policyStamps.clear();this.policyPaused.clear();
      for(const [id,c] of this.consumers){c.close();this.onTrackClosed?.(id);}
      this.consumers.clear();this.closeRetiredAudio();this.clearEvictionTimers();
      for(const [old,next] of this.successions){this.successions.delete(old);if(next.closed)this.forgetProducer(old);}
    }
    this.emitLocalTracks();
    return subscribed;
  }
  private isRelayRefreshFailure(error: unknown) {
    return error instanceof FinchError && error.code === "ice_refresh_failed";
  }
  private async buildMediaDevice():Promise<Device>{
    const {Device}=await this.ensureMediaClient();
    return new Device();
  }
  private async createMediaDevice(routerRtpCapabilities?: types.RtpCapabilities):Promise<Device>{
    if (routerRtpCapabilities) {
      const key = JSON.stringify(routerRtpCapabilities);
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem(this.rtpCapsCacheKey(), key); } catch {}
      }
      if (this.preloadedDevice?.key === key) {
        const ready = this.preloadedDevice.promise;
        this.preloadedDevice = undefined;
        try { return await ready; } catch {}
      }
    }
    return this.buildMediaDevice();
  }
  private renewalIceServers(servers:RTCIceServer[]):RTCIceServer[]{
    const protocol=this.options.turnTransport;
    return servers.flatMap(server=>{
      const urls=(Array.isArray(server.urls)?server.urls:[server.urls]).filter(url=>
        !protocol || (protocol==='tls'?url.startsWith('turns:'):url.startsWith('turn:')&&url.includes(`transport=${protocol}`)),
      );
      return urls.length?[{...server,urls}]:[];
    });
  }
  async restartIce() {
    if (this.state !== 'joined') throw new FinchError('invalid_state','Join before restarting ICE');
    const results = await Promise.allSettled(this.transports.all().map(async transport => {
      if (!transport || transport.closed) return;
      const iceParameters = await this.request<types.IceParameters>('restartIce',{transportId:transport.id});
      await transport.restartIce({iceParameters});
    }));
    const failure = results.find(r => r.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
  async selectedCandidates() {
    const result = [];
    let hasReceivePair = false;
    const transports=this.transports.all(), [,,audio]=transports;
    for (const transport of transports) {
      if (!transport) continue;
      if (transport === audio && hasReceivePair) continue;
      const stats = await transport.getStats();
      const {pair} = selectCandidatePair(stats);
      if (pair?.localCandidateId && pair.remoteCandidateId) {
        const local = stats.get(pair.localCandidateId), remote = stats.get(pair.remoteCandidateId);
        if (local && remote) {
          result.push({direction:transport.direction,local,remote});
          if (transport.direction === 'recv') hasReceivePair = true;
        }
      }
    }
    return result;
  }
  private retiredAudio=new Map<string,RetiredAudioEntry>();
  private closeRetiredAudio(producerId?:string){
    for(const [id,entry] of this.retiredAudio)if(producerId===undefined||entry.producerId===producerId){clearTimeout(entry.timer);entry.consumer.close();this.retiredAudio.delete(id);}
  }
  private retireAudio(producerId:string,consumer:types.Consumer,replacing=false){
    consumer.track.enabled=false;
    const pending:Promise<void>[]=[];
    for(const [id,work] of this.pendingSubscriptions)if(this.announced.get(id)?.kind==='audio')pending.push(work);
    if(!pending.length&&!replacing){consumer.close();return;}
    const finish=()=>{
      if(this.retiredAudio.get(consumer.id)!==entry)return;
      clearTimeout(entry.timer);
      consumer.close();this.retiredAudio.delete(consumer.id);
    };
    const entry:RetiredAudioEntry={
      producerId,consumer,waitFor:replacing?producerId:undefined,finish,timer:setTimeout(finish,1500),
    };
    this.retiredAudio.set(consumer.id,entry);
    if(pending.length)void Promise.allSettled(pending).then(()=>{if(entry.waitFor===undefined)finish();});
  }
  private pendingSubscriptions=new Map<string,Promise<void>>();
  private subscriptionAttempts=new Map<string,{evicted:boolean}>();
  private subscriptionEvictions=new Map<string,number>();
  private evictionTimers=new Map<string,ReturnType<typeof setTimeout>>();
  private clearEvictionTimer(id:string){
    clearTimeout(this.evictionTimers.get(id));this.evictionTimers.delete(id);
  }
  private clearEvictionTimers(){
    for(const timer of this.evictionTimers.values())clearTimeout(timer);
    this.evictionTimers.clear();
  }
  private consumeRequestsInFlight=new Map<types.Transport,number>();
  private consumeBatch=new Map<types.Transport,QueuedConsumer[]>();
  private consumeBatchTimers=new Map<types.Transport,ReturnType<typeof setTimeout>>();
  private resumeQueue: {consumerId: string; generation: number; resolve: () => void; reject: (error: Error) => void}[] = [];
  private resumeScheduled = false;
  private queueResume(consumerId: string, generation: number) {
    return new Promise<void>((resolve, reject) => {
      this.resumeQueue.push({consumerId, generation, resolve, reject});
      if (!this.resumeScheduled) { this.resumeScheduled = true; queueMicrotask(() => this.flushResumeQueue()); }
    });
  }
  private flushResumeQueue() {
    this.resumeScheduled = false;
    const takeLive = (list: typeof this.resumeQueue) => {
      const live: typeof this.resumeQueue = [];
      for (const item of list) {
        if (item.generation === this.generation) live.push(item);
        else item.reject(new FinchError("obsolete_activation", "Media setup superseded"));
      }
      return live;
    };
    const resumeOne = (consumerId: string, items: typeof this.resumeQueue) => {
      void this.request("resume", {consumerId}).then(
        () => { for (const item of items) item.resolve(); },
        error => { const err = toError(error); for (const item of items) item.reject(err); },
      );
    };
    const byId = new Map<string, typeof this.resumeQueue>();
    for (const item of takeLive(this.resumeQueue.splice(0))) {
      const group = byId.get(item.consumerId) ?? [];
      group.push(item);
      byId.set(item.consumerId, group);
    }
    const entries = [...byId.entries()];
    for (let i = 0; i < entries.length; i += 64) {
      const chunk = entries.slice(i, i + 64);
      if (chunk.length === 1) { resumeOne(chunk[0][0], chunk[0][1]); continue; }
      void this.request("resume", {consumerIds: chunk.map(([id]) => id)}).then(
        () => { for (const [, items] of chunk) for (const item of items) item.resolve(); },
        () => { for (const [id, items] of chunk) { const active = takeLive(items); if (active.length) resumeOne(id, active); } },
      );
    }
  }
  private beginConsumeRequest(recv:types.Transport){this.consumeRequestsInFlight.set(recv,(this.consumeRequestsInFlight.get(recv)??0)+1);}
  private endConsumeRequest(recv:types.Transport){
    const remaining=(this.consumeRequestsInFlight.get(recv)??1)-1;
    if(remaining>0){this.consumeRequestsInFlight.set(recv,remaining);return;}
    this.consumeRequestsInFlight.delete(recv);
    this.flushConsumeBatch(recv);
  }
  private queueConsumer(recv:types.Transport,options:types.ConsumerOptions):Promise<types.Consumer>{
    return new Promise((resolve,reject)=>{
      const batch=this.consumeBatch.get(recv);
      if(batch)batch.push({options,resolve,reject});else this.consumeBatch.set(recv,[{options,resolve,reject}]);
      if(!this.consumeBatchTimers.has(recv)){
        const timer=setTimeout(()=>{this.consumeBatchTimers.delete(recv);this.flushConsumeBatch(recv);},300);
        unrefTimer(timer);
        this.consumeBatchTimers.set(recv,timer);
      }
      if((this.consumeRequestsInFlight.get(recv)??0)===0)this.flushConsumeBatch(recv);
    });
  }
  private flushConsumeBatch(recv:types.Transport){
    const timer=this.consumeBatchTimers.get(recv);
    if(timer){clearTimeout(timer);this.consumeBatchTimers.delete(recv);}
    const batch=this.consumeBatch.get(recv);
    if(!batch?.length)return;
    this.consumeBatch.delete(recv);
    for(const {options,resolve,reject} of batch){
      let consumer:Promise<types.Consumer>;
      try{consumer=recv.consume(options);}catch(error){reject(toError(error));continue;}
      consumer.then(resolve,reject);
    }
  }
  private resubscribable(id:string,kind:string|undefined,generation:number,recv:types.Transport|undefined){
    return recv!==undefined&&generation===this.generation&&this.transports.receive(kind)===recv&&this.state==='joined'&&this.actions.has('subscribe')&&!this.tombstones.has(id)&&!this.exhaustedSubscriptions.has(id)&&!this.consumers.has(id)&&!this.pendingSubscriptions.has(id);
  }
  private resubscribeEvicted(id:string,connection:string|undefined,kind:string|undefined,generation:number,recv:types.Transport|undefined){
    if(!this.resubscribable(id,kind,generation,recv)||this.policySelection.get(id)===false)return;
    const evictions=(this.subscriptionEvictions.get(id)??0)+1;
    this.subscriptionEvictions.set(id,evictions);
    if(evictions>5){
      this.subscriptionEvictions.delete(id);this.exhaustedSubscriptions.add(id);
      this.reportError(new FinchError('consumer_closed','Consumer repeatedly evicted before readiness'));
      return;
    }
    if(evictions<=2){this.queuePublication({id,connection,expected:true});return;}
    this.clearEvictionTimer(id);
    const timer=setTimeout(()=>{
      this.evictionTimers.delete(id);
      if(this.resubscribable(id,kind,generation,recv))this.queuePublication({id,connection,expected:true});
    },250*(evictions-2));
    unrefTimer(timer);
    this.evictionTimers.set(id,timer);
  }
  private subscribe(id: string, connection?: string, kind = this.announced.get(id)?.kind) {
    this.clearEvictionTimer(id);
    if(this.exhaustedSubscriptions.has(id)||this.pendingSubscriptions.has(id))return;
    this.health.noteSubscription(id);
    const generation = this.generation, recv = this.transports.receive(kind);
    const current = () => generation === this.generation && this.transports.receive(kind) === recv &&
      this.state === "joined" && this.actions.has("subscribe") && !this.tombstones.has(id) && !this.policyPaused.has(id) && !this.exhaustedSubscriptions.has(id);
    const attempt={evicted:false};
    let evicted=false,paused=false;
    const work=(async () => {
      if (!current() || this.consumers.has(id) || !recv) return;
      for (let tries = 0; tries < 3 && current(); tries++) {
        let consumer: types.Consumer | undefined;
        let serverId: string | undefined;
        let offered: RejectedOffer | undefined;
        attempt.evicted=false;
        try {
          let options: types.ConsumerOptions;
          this.beginConsumeRequest(recv);
          try {
            const consume = () => this.request<types.ConsumerOptions>("consume", {
              transportId: recv.id, producerId: id, rtpCapabilities: this.receiveCapsStored ? undefined : this.receiveCapabilities(),
            });
            options = await consume().catch(error => {
              if (!(error instanceof FinchError) || error.code !== 'capabilities_required') throw error;
              this.receiveCapsStored = false;
              return consume();
            });
          } catch (error) {
            this.endConsumeRequest(recv);
            throw error;
          }
          serverId = options.id;
          offered = {kind: options.kind ?? kind, mid: options.rtpParameters?.mid, ssrcs: (options.rtpParameters?.encodings ?? []).flatMap(e => [e.ssrc, e.rtx?.ssrc]).filter((x): x is number => typeof x === 'number')};
          if (!current() || attempt.evicted) { this.endConsumeRequest(recv); return; }
          this.offersInFlight.add(offered);
          const {onRtpReceiver} = this.options;
          let refused: Error | undefined;
          let receiverHookInvoked = false;
          if (onRtpReceiver) {
            const media = {producerId: id, kind: options.kind!, connection: connection ?? this.announced.get(id)?.connection};
            options.onRtpReceiver = receiver => {
              receiverHookInvoked = true;
              try { requireSync("onRtpReceiver", onRtpReceiver(receiver, media)); } catch (error) { refused = toError(error); }
            };
          }
          const batched = this.queueConsumer(recv, options);
          this.endConsumeRequest(recv);
          consumer = await this.measureHealthPhase(options.id,'consume',()=>batched);
          this.receivingConsumers.add(consumer);
          if (refused) throw refused;
          if (onRtpReceiver && !receiverHookInvoked) throw new FinchError("rtp_hook_not_invoked", "onRtpReceiver hook was not invoked");
          if (!current() || attempt.evicted) return;
          await this.queueResume(consumer.id, generation);
          if (!current() || attempt.evicted) return;
          this.consumers.set(id, consumer);this.subscriptionEvictions.delete(id);
          const committed=consumer;
          committed.observer.on('close',()=>this.clearDecoderLayer(committed.id));
          if(this.successorOf(id))void this.presentSuccessor(consumer,connection);
          else this.onTrack?.(consumer.track, id, connection);
          return;
        } catch (e) {
          if(serverId && !consumer && errorName(e)==='OperationError')this.noteRejectedOffer(offered);
          if (!current() || attempt.evicted) return;
          if(e instanceof FinchError && e.code==='policy_paused'){this.policyPaused.add(id);return;}
          if(serverId && !consumer && errorName(e)==='OperationError' && !this.renewing && this.transports.canReplace(this.transports.receiveSlot(kind))){
            void this.replaceMediaTransport(this.transports.receiveSlot(kind),generation).catch(error=>this.reportError(error));
            return;
          }
          const terminal = e instanceof AuthorizationError || (e instanceof FinchError && e.code === "rtp_hook_not_invoked");
          if (terminal || tries === 2) { this.exhaustedSubscriptions.add(id);this.reportError(e); return; }
        } finally {
          evicted=attempt.evicted;paused=this.policyPaused.has(id);
          if (offered) this.offersInFlight.delete(offered);
          if (consumer) this.receivingConsumers.delete(consumer);
          if (!consumer || this.consumers.get(id) !== consumer) {
            consumer?.close();
            if (!evicted && generation === this.generation && this.transports.receive(kind)===recv) {
              if (this.resumingSignal || (this.socket !== undefined && this.socket.readyState !== WebSocket.OPEN)) {
                if (serverId) this.pendingConsumerCloses.add(serverId);
              } else {
                try {
                  await this.request("closeConsumer", serverId ? {consumerId:serverId} : {producerId:id});
                } catch (error) {
                  if (generation === this.generation) {
                    if (this.resumingSignal || (this.resumeKey && error instanceof FinchError && (error.code === 'not_connected' || error.code === 'connection_closed' || error.code === 'request_timeout'))) {
                      if (serverId) this.pendingConsumerCloses.add(serverId);
                    } else {
                      this.socket?.close(); this.dispose(); this.reportError(error);
                    }
                  }
                }
              }
            }
          }
        }
        await new Promise(resolve => setTimeout(resolve, 250 * (tries + 1)));
      }
    })();
    this.pendingSubscriptions.set(id,work);this.subscriptionAttempts.set(id,attempt);
    void work.finally(()=>{
      if(this.pendingSubscriptions.get(id)===work)this.pendingSubscriptions.delete(id);
      if(this.subscriptionAttempts.get(id)===attempt)this.subscriptionAttempts.delete(id);
      if(evicted)this.resubscribeEvicted(id,connection,kind,generation,recv);
      else if(paused&&this.policySelection.get(id)===true&&this.resubscribable(id,kind,generation,recv))this.queuePublication({id,connection,expected:true});
    }).catch(()=>{});
    if(kind==='audio')for(const entry of this.retiredAudio.values())if(entry.waitFor===id){
      entry.waitFor=undefined;
      void work.finally(entry.finish);
    }
    this.subscriptions=Promise.all([this.subscriptions,work]).then(()=>{});
  }
  private muted = new Set<"mic" | "camera">();
  private dirtyMute = new Set<"mic" | "camera">();
  private muteVersion = new Map<"mic" | "camera", number>();
  private muteTail = new Map<"mic" | "camera", Promise<void>>();
  private clearMuteState() { this.muted.clear(); this.dirtyMute.clear(); this.muteVersion.clear(); this.muteTail.clear(); }
  private enqueueMute<T>(source: "mic" | "camera", fn: () => Promise<T>): Promise<T> {
    const run = (this.muteTail.get(source) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.muteTail.set(source, run.then(() => {}, () => {}));
    return run;
  }
  private applyLocalMute(p: types.Producer, muted: boolean) {
    if (p.track) p.track.enabled = !muted;
    if (muted === p.paused) return;
    if (muted) p.pause(); else p.resume();
    if (p.kind === "video") void this.applySenderDemand(p.id, 2);
  }
  isMuted(source: "mic" | "camera") { return this.muted.has(source); }
  async setMuted(source: "mic" | "camera", muted: boolean): Promise<boolean> {
    const version = (this.muteVersion.get(source) ?? 0) + 1;
    this.muteVersion.set(source, version);
    if (muted) this.muted.add(source); else this.muted.delete(source);
    const p = this.publications.get(source);
    if (!p) return muted;
    this.applyLocalMute(p, muted);
    if (this.state !== "joined" || this.resumingSignal || (this.socket && this.socket.readyState !== WebSocket.OPEN)) {
      this.dirtyMute.add(source);
      return muted;
    }
    await this.enqueueMute(source, async () => {
      if (this.muteVersion.get(source) !== version || this.publications.get(source) !== p) return;
      try {
        await this.request(muted ? "pauseProducer" : "resumeProducer", {producerId: p.id});
        if (this.muteVersion.get(source) === version && this.publications.get(source) === p) this.dirtyMute.delete(source);
      } catch (error) {
        this.dirtyMute.add(source);
        throw error;
      }
    });
    return muted;
  }
  private async syncMuteState(force = false, allowDuringResume = false, timeoutMs = 5_000) {
    const canSend = () => (allowDuringResume || !this.resumingSignal) && (!this.socket || this.socket.readyState === WebSocket.OPEN);
    if (!canSend()) return;
    for (const source of ["mic", "camera"] as const) {
      await this.enqueueMute(source, async () => {
        if (!canSend()) return;
        const p = this.publications.get(source);
        if (!p || p.closed) { this.dirtyMute.delete(source); return; }
        const version = this.muteVersion.get(source), muted = this.muted.has(source);
        if (!this.dirtyMute.has(source) && !force && Boolean(p.paused) === muted) return;
        this.applyLocalMute(p, muted);
        const method = muted ? "pauseProducer" : "resumeProducer";
        try {
          await (allowDuringResume && this.resumingSignal ? this.sendSignalRequest(method, {producerId: p.id}, timeoutMs) : this.request(method, {producerId: p.id}, timeoutMs));
          if (this.muteVersion.get(source) === version && this.publications.get(source) === p) this.dirtyMute.delete(source);
        } catch { this.dirtyMute.add(source); }
      });
    }
  }
  private selectedDevices = new Map<"mic" | "camera", string>();
  async rememberDevice(source: "mic" | "camera", deviceId: string): Promise<void> {
    this.selectedDevices.set(source, deviceId);
    try { await this.options.deviceStorage?.set(source, deviceId); } catch {}
  }
  private async readStoredDevice(source: "mic" | "camera") {
    const selected = this.selectedDevices.get(source);
    if (selected !== undefined) return selected || undefined;
    try { const id = await this.options.deviceStorage?.get(source); return typeof id === "string" && id ? id : undefined; }
    catch { return undefined; }
  }
  private async saveStoredDevice(source: "mic" | "camera", deviceId?: string) {
    if (deviceId) await this.rememberDevice(source, deviceId);
  }
  publish(source: "screen", opts?: ScreenPublishOptions): Promise<MediaStreamTrack>;
  publish(source: Source, deviceId?: string): Promise<MediaStreamTrack>;
  publish(source: Source, deviceIdOrOpts?: string | ScreenPublishOptions): Promise<MediaStreamTrack> {
    const pending = this.publishing.get(source);
    if (pending) return pending;
    const restoring = this.recovering && this.desired.has(source);
    const work = this.startPublish(source, deviceIdOrOpts), intent = this.sourceIntents.get(source);
    void work.catch(() => {
      if (!restoring && this.sourceIntents.get(source) === intent && !this.publications.has(source)) this.desired.delete(source);
    });
    return work;
  }
  private startPublish(source: Source, deviceIdOrOpts?: string | ScreenPublishOptions): Promise<MediaStreamTrack> {
    const pending = this.publishing.get(source);
    if (pending) return pending;
    this.desired.add(source);
    const intent = Symbol(source);
    this.sourceIntents.set(source, intent);
    const work = this.captureAcrossSendReplacement(source, intent, deviceIdOrOpts);
    this.publishing.set(source, work);
    void work.finally(() => {
      if (this.publishing.get(source) === work) this.publishing.delete(source);
    }).catch(() => {});
    return work;
  }
  private async captureAcrossSendReplacement(source: Source, intent: symbol, deviceIdOrOpts?: string | ScreenPublishOptions): Promise<MediaStreamTrack> {
    const generation = this.generation;
    const wanted = () => generation === this.generation && this.state === "joined" && this.sourceIntents.get(source) === intent;
    if (!this.transports.send && this.sendReplacement) await this.sendReplacement;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.capture(source, intent, deviceIdOrOpts);
      } catch (error) {
        if (!(error instanceof SendTransportReplaced)) throw error;
        if (attempt < 2) {
          await this.sendReplacement;
          if (wanted() && this.transports.send) continue;
        }
        if (!wanted()) throw new FinchError("obsolete_capture", "Publication superseded");
        if (this.retained.get(source) === error.track) this.retained.delete(source);
        if (source !== 'screen' && this.processing.get(source)?.track === error.track && this.previews.get(source) !== error.track && !this.publications.has(source)) this.releaseProcessing(source);
        for (const track of error.tracks) this.stopUnownedTrack(track);
        throw error.cause;
      }
    }
  }
  private async capture(source: Source, intent: symbol, deviceIdOrOpts?: string | ScreenPublishOptions): Promise<MediaStreamTrack> {
    if (this.state !== "joined")
      throw new FinchError("invalid_state", "Join before publishing");
    if (this.publications.has(source))
      return this.publications.get(source)!.track!;
    if (!this.transports.send) throw new AuthorizationError("action_denied", "Publication is not authorized");
    if (this.resumingSignal && !this.replayingSignal && !this.retained.has(source)) throw new FinchError("not_connected", "Connect first");
    const deviceId = typeof deviceIdOrOpts === "string" ? deviceIdOrOpts : undefined;
    const screenOpts = typeof deviceIdOrOpts === "object" ? deviceIdOrOpts : undefined;
    const generation = this.generation, send = this.transports.send;
    const current = () => generation === this.generation && this.state === "joined" &&
      this.sourceIntents.get(source) === intent && this.transports.send === send;
    const wanted = () => generation === this.generation && this.state === "joined" && this.sourceIntents.get(source) === intent;
    const sendReplaced = () => wanted() && this.transports.send !== send;
    const exact = Boolean(deviceId), stale = exact ? this.retained.get(source) : undefined;
    if (stale) { this.retained.delete(source); this.stopUnownedTrack(stale); }
    const retained = exact ? undefined : (this.retained.get(source) ?? (source==='screen'?undefined:this.previews.get(source)));
    const targetDevice = source === "screen" ? undefined : (deviceId || (retained ? undefined : await this.readStoredDevice(source)));
    const stream = retained ? new MediaStream([retained])
      : source === "screen"
        ? await navigator.mediaDevices.getDisplayMedia({video:{width:{ideal:1920,max:1920},height:{ideal:1200,max:1200},frameRate:{ideal:30,max:30}}})
        : await navigator.mediaDevices.getUserMedia({
            video: source === "camera" ? cameraVideoConstraints(targetDevice, exact) : false,
            audio: source === "mic" ? (targetDevice ? {deviceId: exact ? {exact: targetDevice} : {ideal: targetDevice}} : true) : false,
          });
    const raw = source === "screen" ? (stream.getTracks().find(t => t.kind === "video") ?? stream.getTracks()[0]) : stream.getTracks()[0];
    if ((source === "camera" || source === "screen") && "contentHint" in raw) raw.contentHint = source === "screen" ? "detail" : "motion";
    const track = source==='screen'?raw:await this.processInput(source,raw,wanted);
    if (sendReplaced()) { this.retained.set(source, track); throw new SendTransportReplaced(new FinchError("obsolete_capture", "Send transport replaced"), track, stream.getTracks()); }
    if (!current()) {
      if(source!=='screen' && this.processing.get(source)?.track===track)this.releaseProcessing(source);
      stream.getTracks().forEach((t) => this.stopUnownedTrack(t));
      throw new FinchError("invalid_state", "Call left during capture");
    }
    this.pendingLocalTracks.set(source, track);
    this.emitLocalTracks();
    const previous = this.sourceTails.get(source) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.sourceTails.set(source, tail);
    await previous;
    let senderGated = false;
    const preMuteEnabled = track.enabled;
    try {
      if (!current()) throw new FinchError("obsolete_capture", "Publication superseded");
      const muted = source !== "screen" && this.muted.has(source);
      if (muted) track.enabled = false;
      if (source === "screen") this.screenSimulcastActive = Boolean(screenOpts?.simulcast);
      const codecsVersionAtPlan = this.roomCodecsVersion;
      const produceOpts: types.ProducerOptions = {track, stopTracks: false, appData: muted ? {source, paused: true} : {source}};
      if (source === "mic") produceOpts.codecOptions = {opusPtime: Math.min(this.options.audioPtime ?? this.gatewayPtime, this.gatewayPtime)};
      if (source === "camera" || source === "screen") {
        const plan = selectVideoPublishPlan({source, preference: this.options.videoCodec ?? "auto", roomVideoCodecs: this.negotiatedVideoCodecs, sendCaps: this.transports.sendRtpCapabilities, handlerName: this.detectedHandlerName, screenSimulcast: Boolean(screenOpts?.simulcast), transformed: Boolean(this.options.onRtpSender), av1Screen: isChromium()});
        produceOpts.encodings = plan.encodings; if (plan.codec) produceOpts.codec = plan.codec;
      }
      if (source === "screen" && this.outgoingScreen && !this.outgoingScreen.closed) produceOpts.appData = {source, replaces: this.outgoingScreen.id};
      const {onRtpSender} = this.options;
      let senderHookInvoked = false;
      if (onRtpSender) {
        senderGated = true;
        track.enabled = false;
        produceOpts.onRtpSender = sender => {
          requireSync("onRtpSender", onRtpSender(sender, {source}));
          senderHookInvoked = true;
          senderGated = false;
          track.enabled = preMuteEnabled && !(source !== "screen" && this.muted.has(source));
        };
      }
      const producer = await send.produce(produceOpts);
      if (onRtpSender && !senderHookInvoked) {
        producer.close();
        if (generation === this.generation) await this.request("closeProducer", {producerId: producer.id}).catch(() => {});
        throw new FinchError("rtp_hook_not_invoked", "onRtpSender hook was not invoked");
      }
      if (muted) producer.pause();
      if (source === "screen" && producer.rtpSender) {
        const parameters = producer.rtpSender.getParameters();
        parameters.degradationPreference = "maintain-resolution";
        await producer.rtpSender.setParameters(parameters).catch(() => {});
      }
      if (!current()) {
        producer.close();
        if (generation === this.generation) {
          this.pendingProducerCloses.add(producer.id);
          await this.request("closeProducer", {producerId: producer.id}).then(() => this.pendingProducerCloses.delete(producer.id), () => {});
        }
        throw new FinchError("obsolete_capture", "Publication superseded");
      }
      if (this.pendingLocalTracks.get(source) === track) this.pendingLocalTracks.delete(source);
      this.publications.set(source, producer);if(source!=='screen')this.previews.delete(source);if(this.retained.get(source)===track)this.retained.delete(source);
      if (source === 'camera') void probeUplink(producer, run => this.queueSenderChange(run).catch(() => {}));
      if (source === 'screen') void adaptScreenRate(producer, run => this.queueSenderChange(run));
      if ((source === "camera" || source === "screen") && this.roomCodecsVersion !== codecsVersionAtPlan && !this.isVideoProducerAllowed(producer)) this.reconcileActiveVideoCodecs(generation);
      if (source !== "screen") {
        const nowMuted = this.muted.has(source);
        if (nowMuted !== muted) {
          this.applyLocalMute(producer, nowMuted);
          this.dirtyMute.add(source);
          await this.syncMuteState().catch(() => {});
        }
        if (deviceId) await this.saveStoredDevice(source, deviceId);
      }
      void this.applySenderDemand(producer.id);this.emitLocalTracks();
      producer.on("trackended", () => {
        if (this.publications.get(source) !== producer && this.outgoingScreen !== producer) return;
        void (source==='screen'?this.unpublish(source):this.replaceInput(source,'')).catch((e) => this.reportError(e));
      });
      if (source === "screen" && track.readyState === "ended" && this.publications.get(source) === producer) await this.unpublish(source);
      return track;
    } catch (e) {
      if (this.pendingLocalTracks.get(source) === track) { this.pendingLocalTracks.delete(source); this.emitLocalTracks(); }
      const keptPreview = source !== "screen" && this.previews.get(source) === track;
      if (senderGated && track.readyState === "live" && (sendReplaced() || keptPreview)) track.enabled = preMuteEnabled;
      if (sendReplaced()) { this.retained.set(source, track); throw new SendTransportReplaced(e, track, stream.getTracks()); }
      if(current() && this.retained.get(source)===track)this.retained.delete(source);
      if(source!=='screen' && this.processing.get(source)?.track===track && this.previews.get(source)!==track && this.retained.get(source)!==track && !this.publications.has(source))this.releaseProcessing(source);
      stream.getTracks().forEach((t) => this.stopUnownedTrack(t));
      throw e;
    } finally {
      release();
      this.endSourceTail(source, tail);
    }
  }
  async replaceInput(source: "mic" | "camera", deviceId: string): Promise<MediaStreamTrack> {
    const producer=this.publications.get(source);
    if(!producer)return this.publish(source,deviceId);
    const generation=this.generation,intent=Symbol(source);
    this.sourceIntents.set(source,intent);
    const current=()=>generation===this.generation && this.state==='joined' && this.publications.get(source)===producer && this.sourceIntents.get(source)===intent;
    const stream=await navigator.mediaDevices.getUserMedia({
      audio:source==='mic'?(deviceId?{deviceId:{exact:deviceId}}:true):false,
      video:source==='camera'?cameraVideoConstraints(deviceId || undefined, true):false,
    });
    const raw=stream.getTracks().find(t=>t.kind===(source==='mic'?'audio':'video'));
    let track=raw;
    const previous=this.sourceTails.get(source)??Promise.resolve();
    let release!:()=>void;
    const tail=new Promise<void>(r=>{release=r;});this.sourceTails.set(source,tail);
    await previous;
    const old=producer.track,oldProcessing=this.processing.get(source);
    let candidate:typeof oldProcessing;
    try{
      if(!current())throw new FinchError('obsolete_capture','Input replacement superseded');
      if(raw)track=await this.processInput(source,raw,current);candidate=this.processing.get(source);
      if(!current())throw new FinchError('obsolete_capture','Input replacement superseded');
      if(!track||track.readyState!=='live')throw new FinchError('invalid_capture','Replacement input is unavailable');
      if(this.muted.has(source))track.enabled=false;
      try {
        await producer.replaceTrack({track});
      } catch (replaceError) {
        if (!current()) throw new FinchError('obsolete_capture', 'Input replacement superseded');
        throw replaceError;
      }
      if(!current()){
        if(generation===this.generation && this.publications.get(source)===producer && old?.readyState==='live'){
          try {await producer.replaceTrack({track:old});}
          catch(rollbackError){
            if(this.publications.get(source)===producer){
              this.publications.delete(source);this.desired.delete(source);
              if(old.readyState==='live'&&!this.retained.has(source))this.retained.set(source,old);
              producer.close();this.emitLocalTracks();
              this.reportError(rollbackError);
              if(this.resumeKey)this.pendingProducerCloses.add(producer.id);
              try {await this.request('closeProducer',{producerId:producer.id});this.pendingProducerCloses.delete(producer.id);}
              catch(closeError){
                if(generation===this.generation){
                  if(closeError instanceof AuthorizationError&&closeError.code==='scope_mismatch')this.pendingProducerCloses.delete(producer.id);
                  else if(!this.resumingSignal&&!(this.resumeKey&&closeError instanceof FinchError&&['not_connected','connection_closed','request_timeout'].includes(closeError.code))){
                    this.pendingProducerCloses.delete(producer.id);this.socket?.close();this.dispose();
                  }
                }
              }
            }
            throw rollbackError;
          }
        }
        else this.stopUnownedTrack(old);
        throw new FinchError('obsolete_capture','Input replacement superseded');
      }
      this.releaseActivityMeters(producer.id);
      this.health.forgetPath(producer.id);
      if(oldProcessing && oldProcessing!==candidate){this.disposeProcessor(source,oldProcessing);oldProcessing.raw.stop();if(oldProcessing.track!==old)oldProcessing.track.stop();}
      old?.stop();
      for(const extra of stream.getTracks())if(extra!==track)extra.stop();
      await this.saveStoredDevice(source, deviceId);
      this.emitLocalTracks();
      return track;
    }catch(error){
      if(candidate && candidate!==oldProcessing){this.releaseProcessing(source);if(oldProcessing && generation===this.generation)this.processing.set(source,oldProcessing);}
      for(const captured of stream.getTracks())this.stopUnownedTrack(captured);
      this.stopUnownedTrack(old);
      throw error;
    }finally{release();this.endSourceTail(source,tail);}
  }
  publishCamera() {
    return this.publish("camera");
  }
  publishMic() {
    return this.publish("mic");
  }
  publishScreen(opts?: ScreenPublishOptions) {
    return this.publish("screen", opts);
  }
  async unpublish(source: Source) {
    this.desired.delete(source);
    if (source === "screen") { this.screenSimulcastActive = false; this.forgetScreenRetries(); void this.closeOutgoingScreen(); }
    if(source!=='screen'){this.muted.delete(source);this.dirtyMute.delete(source);this.muteVersion.delete(source);this.muteTail.delete(source);const preview=this.previews.get(source);this.previewIntents.delete(source);this.previews.delete(source);this.releaseProcessing(source);preview?.stop();if(preview)this.emitLocalTracks();}
    this.sourceIntents.delete(source);
    this.publishing.delete(source);
    const retained=this.retained.get(source);this.retained.delete(source);
    retained?.stop();
    const capturing = this.pendingLocalTracks.get(source);
    if (this.pendingLocalTracks.delete(source)) { this.stopUnownedTrack(capturing); this.emitLocalTracks(); }
    const p = this.publications.get(source);
    if (!p) return;
    this.publications.delete(source);this.emitLocalTracks();
    p.close();
    if(p.track!==retained)p.track?.stop();
    p.track?.dispatchEvent(new Event("ended"));
    if (!this.resumeKey) {
      await this.request("closeProducer", { producerId: p.id });
      return;
    }
    this.pendingProducerCloses.add(p.id);
    if (this.resumingSignal || this.socket?.readyState !== WebSocket.OPEN) return;
    try {
      await this.request("closeProducer", {producerId: p.id});
      this.pendingProducerCloses.delete(p.id);
    } catch (error) {
      if (!this.resumingSignal) throw error;
    }
  }
  mediaInventory(): Promise<{
    producers: {id:string;kind:string;source?:Source}[];
    consumers: {id:string;producerId:string;paused:boolean;preferredLayers?:{spatialLayer:number;temporalLayer?:number};currentLayers?:{spatialLayer:number;temporalLayer?:number}}[];
    transports: {id:string;direction:string}[];
  }> { return this.request("mediaInventory"); }
  private reportMedia:{at:number;kind:string;values:Record<string,number>}[]=[];
  private reportStates:{at:number;state:State}[]=[];
  private reportErrors:{at:number;code:string}[]=[];
  private receiveOfferRejections:{at:number;kind:'audio'|'video';conflict:'mid'|'ssrc'|'none';liveConsumers:number}[]=[];
  private offersInFlight=new Set<RejectedOffer>();
  private receivingConsumers=new Set<types.Consumer>();
  private noteRejectedOffer(offered:RejectedOffer|undefined){
    const slot=this.transports.receiveSlot(offered?.kind);
    const consumers=[...this.consumers.values(),...this.receivingConsumers,...[...this.retiredAudio.values()].map(r=>r.consumer)]
      .filter(c=>!c.closed&&this.transports.receiveSlot(c.kind)===slot);
    const others:RejectedOffer[]=[...consumers.map(c=>({kind:c.kind,mid:c.rtpParameters?.mid,ssrcs:(c.rtpParameters?.encodings??[]).flatMap(e=>[e.ssrc,e.rtx?.ssrc]).filter((x):x is number=>typeof x==='number')})),
      ...[...this.offersInFlight].filter(o=>o!==offered&&this.transports.receiveSlot(o.kind)===slot)];
    const batch=offered?[offered,...[...this.offersInFlight].filter(o=>o!==offered&&this.transports.receiveSlot(o.kind)===slot)]:[];
    const clash=(a:RejectedOffer,b:RejectedOffer,key:'mid'|'ssrc')=>a!==b&&(key==='mid'?a.mid!==undefined&&a.mid===b.mid:a.ssrcs.some(x=>b.ssrcs.includes(x)));
    const conflict=(['mid','ssrc'] as const).find(key=>batch.some(a=>others.some(b=>clash(a,b,key))))??'none';
    this.receiveOfferRejections.push({at:Date.now(),kind:offered?.kind==='video'?'video':'audio',conflict,liveConsumers:consumers.length});
    this.receiveOfferRejections=this.receiveOfferRejections.slice(-8);
  }
  private rememberReportError(error:unknown){
    const candidate=errorCode(error);
    const code=candidate && (authCodes.has(candidate)||['removed','banned','room_ended','ice_refresh_failed','connection_closed','processor_failed','media_recovery_exhausted','not_connected','request_timeout','invalid_poll','invalid_option','poll_closed','rate_limited'].includes(candidate))?candidate:'other';
    this.reportErrors.push({at:Date.now(),code});this.reportErrors=this.reportErrors.slice(-32);
  }
  private reportError(error:unknown){this.rememberReportError(error);this.onError?.(toError(error));}
  async createProblemReport():Promise<string>{
    const allowedStates=['new','connecting','connected','disconnected','failed','closed','checking','completed'];
    const media=await Promise.all([...this.publications.values(),...this.consumers.values()].slice(0,32).map(async m=>{
      const rows=await this.health.readStats(m);
      return extractReportStats(rows).map(entry=>({kind:m.kind==='audio'?'audio':'video',...entry.values}));
    }));
    let deviceKinds:string[]=[];
    if(typeof navigator!=='undefined'&&navigator.mediaDevices){
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{const devices=await Promise.race([navigator.mediaDevices.enumerateDevices(),new Promise<MediaDeviceInfo[]>(resolve=>{timer=setTimeout(()=>resolve([]),500);})]);deviceKinds=[...new Set(devices.map(d=>d.kind).filter(k=>['audioinput','audiooutput','videoinput'].includes(k)))];}catch{}finally{clearTimeout(timer);}
    }
    const agent=typeof navigator==='undefined'?'':navigator.userAgent;
    const browser=/Firefox\/(\d+)/.exec(agent)?.[0]??/Chrome\/(\d+)/.exec(agent)?.[0]??(/Version\/(\d+).*Safari/.exec(agent)?.[1]?'Safari':'unknown');
    const history=this.healthPhases.slice(-64).map(e=>({at:e.at,phase:allowedStates.includes(e.phase.split(':').at(-1)!)?e.phase.split(':').at(-1):'other'}));
    const layers=[...this.visibleDemand,...this.pinnedDemand].slice(0,32).map(d=>({spatial:Number.isFinite(d.spatialLayer)?d.spatialLayer:null,temporal:Number.isFinite(d.temporalLayer)?d.temporalLayer:null}));
    const report={version:1,sdkVersion:SDK_VERSION,at:Date.now(),browser,state:this.state,states:this.reportStates.slice(-32),connectionHistory:history,media:media.flat(),recentMedia:this.reportMedia.slice(-64),errors:this.reportErrors.slice(-32),receiveOfferRejections:this.receiveOfferRejections.slice(-8),deviceKinds,selection:{visible:this.visibleDemand.length,pinned:this.pinnedDemand.length,layers}};
    const encoded=JSON.stringify(report);
    return new TextEncoder().encode(encoded).length<=32768?encoded:JSON.stringify({version:1,sdkVersion:SDK_VERSION,at:report.at,state:this.state,truncated:true});
  }
  async exportDiagnostics(playback: {producerId:string;paused?:boolean;readyState?:number;playRejected?:boolean}[] = []):Promise<string> {
    const generation=this.generation;
    const sample=async()=>{
      const media:DiagnosticMediaEntry[]=[];
      for(const [source,p] of this.publications)media.push({direction:"send",source,producerId:p.id,kind:p.kind,track:p.track,media:p});
      for(const [id,c] of this.consumers)media.push({direction:"recv",producerId:id,consumerId:c.id,kind:c.kind,track:c.track,media:c});
      return Promise.all(media.slice(0,32).map(async entry=>{
        const rows=await this.health.readStats(entry.media);
        const r=entry.direction==="send"?sourceCounters(rows,"outbound-rtp"):rows.find(r=>r.type==="inbound-rtp"&&!r.isRemote);
        const counters:Record<string,number|null>={};
        for(const field of ["packetsSent","bytesSent","packetsReceived","bytesReceived","framesEncoded","framesDecoded","totalAudioEnergy"] as const){counters[field]=typeof r?.[field]==="number"?r[field]:null;}
        return {direction:entry.direction,source:entry.source,producerId:entry.producerId,consumerId:entry.consumerId,kind:entry.kind,
          sourceEnergy:entry.direction==="send"&&entry.kind==="audio"&&this.meters.get(entry.producerId)?.context.state==="running"?
            this.meters.get(entry.producerId)!.values.reduce((sum,v)=>sum+v*v,0)/this.meters.get(entry.producerId)!.values.length:null,
          track:entry.track?{enabled:entry.track.enabled,muted:entry.track.muted,state:entry.track.readyState}:null,counters};
      }));
    };
    const before=await sample();await new Promise(r=>setTimeout(r,1000));const after=await sample();
    if(generation!==this.generation)throw new FinchError("obsolete_activation","Diagnostic activation changed");
    const media=after.map(row=>{
      const old=before.find(p=>p.producerId===row.producerId&&p.consumerId===row.consumerId);
      const delta:Record<string,number|null>={};
      for(const [key,value] of Object.entries(row.counters)){
        const previous=old?.counters[key];delta[key]=typeof value==="number"&&typeof previous==="number"&&value>=previous?value-previous:null;
      }
      return {...row,delta};
    });
    const paths=await Promise.all(this.transports.all().filter((t):t is types.Transport=>!!t).map(async t=>{
      const {local, remote}=selectCandidatePair(await this.health.readStats(t), true);
      return {id:t.id,direction:t.direction,state:t.connectionState,localClass:local?.candidateType??null,remoteClass:remote?.candidateType??null,protocol:local?.protocol??null};
    }));
    let diagnosticEvidence=this.health.lastEvidence;
    if(this.state==='joined'&&this.socket?.readyState===WebSocket.OPEN){
      try{diagnosticEvidence=await this.request<Evidence>('mediaEvidence');}catch{}
    }
    if(generation!==this.generation)throw new FinchError("obsolete_activation","Diagnostic activation changed");
    const report={version:1,at:Date.now(),activation:generation,state:this.state,lastCloseReason:this.lastCloseReason,server:diagnosticEvidence??null,
      media,paths,health:this.mediaHealth(),recovery:this.healthEvents.slice(-60),recoveryPhases:this.healthPhases.slice(-160),
      playback:playback.filter(p=>this.consumers.has(p.producerId)).slice(0,32).map(p=>({producerId:p.producerId,paused:typeof p.paused==="boolean"?p.paused:undefined,readyState:typeof p.readyState==="number"?p.readyState:undefined,playRejected:typeof p.playRejected==="boolean"?p.playRejected:undefined}))};
    let encoded=JSON.stringify(report);
    if(new TextEncoder().encode(encoded).length>65536)encoded=JSON.stringify({version:1,at:report.at,activation:generation,state:this.state,truncated:true});
    return encoded;
  }
  async inboundStats() {
    const entries = [...this.consumers.entries()];
    const reports = await Promise.all(
      entries.map(([,c]) => c.getStats()),
    );
    return reports.flatMap((r, index) => {
      const [producerId, consumer] = entries[index];
      return [...r.values()].flatMap((v) =>
        isInboundRtpStat(v)
          ? [{
              producerId,
              statsId: v.id,
              consumerId: consumer.id,
              kind: v.kind,
              active: !consumer.paused && consumer.track.enabled,
              packetsReceived: v.packetsReceived,
              framesDecoded: typeof v.framesDecoded === 'number' ? v.framesDecoded : undefined,
              totalAudioEnergy: typeof v.totalAudioEnergy === 'number' ? v.totalAudioEnergy : undefined,
              bytesReceived: v.bytesReceived,
            }]
          : [],
      );
    });
  }
  private rebuild?: Promise<Error | undefined>;
  private recoveryPhase: Parameters<NonNullable<Call['onRecoveryChange']>>[0];
  private setRecovery(phase: Parameters<NonNullable<Call['onRecoveryChange']>>[0]) {
    this.recoveryPhase = phase;
    this.onRecoveryChange?.(phase);
  }
  private async settleRecovery(generation: number) {
    const pending = () => generation === this.generation && this.recoveryPhase === "media_pending";
    await this.subscriptions.catch(() => {});
    while (pending()) {
      const needed = new Set([...this.consumers.values()].map(consumer => this.transports.receive(consumer.kind)));
      if (this.publications.size) needed.add(this.transports.send);
      if ([...needed].every(transport => transport?.connectionState === "connected")) {
        this.setRecovery(undefined);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  private async recaptureSource(source: Source) {
    const generation = this.generation;
    try {
      await this.republishSource(source);
    } catch (error) {
      const interrupted = error instanceof FinchError && ["not_connected", "connection_closed", "request_timeout"].includes(error.code);
      if (interrupted || generation !== this.generation || this.state !== "joined") throw error;
      if (!this.desired.has(source)) return;
      this.desired.delete(source);
      this.reportError(error);
    }
  }
  private joiningDemand?: InitialDemand;
  private resumeSettled?: () => void;
  private async recover(sources: Source[], takeover: boolean): Promise<Error | undefined> {
    const config = this.options.recovery!;
    const controller = new AbortController();
    const {signal} = controller;
    this.rebuildController = controller;
    this.recovering = true;
    const started = performance.now();
    const expired = new FinchError("reconnect_timeout", "Fresh-grant recovery deadline exceeded");
    const budget = config.reconnectBudgetMs ?? 90_000;
    const expire = () => controller.abort(expired);
    const timer = setTimeout(expire, budget);
    const check = () => {
      if (performance.now() >= started + budget) expire();
      signal.throwIfAborted();
    };
    const stopped = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {once:true});
    });
    const rebuild = async () => {
      let backoff = takeover ? 1000 : 250;
      for (;;) {
        await waitForReconnect(backoff, signal);
        check();
        try {
          const grant = await config.freshGrant("reconnect", signal);
          check();
          this.validateRecoveryGrant(grant);
          const nextUrl = grant.signaling_url ?? this.signalingUrl!;
          const baseUrl = typeof globalThis.location?.href === "string" ? globalThis.location.href : "http://localhost";
          const secureUrl = (u: string) => { const p = new URL(u, baseUrl).protocol; return p === "wss:" || p === "https:"; };
          if (this.signalingUrl && secureUrl(this.signalingUrl) && !secureUrl(nextUrl)) {
            throw new AuthorizationError("scope_mismatch", "Signaling URL cannot downgrade from wss://");
          }
          await this.connect(nextUrl);
          check();
          await this.join({...grant,initialReceiverDemand:this.currentDemand()??this.joiningDemand});
          check();
          if (config.recapture) {
            for (const source of sources) {
              if (this.desired.has(source)) await this.recaptureSource(source);
              check();
            }
          }
          this.setRecovery("media_pending");
          void this.settleRecovery(this.generation);
          return;
        } catch (error) {
          check();
          this.socket?.close(); this.dispose();
          if (error instanceof AuthorizationError && error.code !== "replacement_unavailable") throw error;
          backoff = Math.min(5000, backoff * 2);
        }
      }
    };
    try {
      this.socket?.close(4008, "rebuild");
      this.dispose();
      this.setRecovery("recovering");
      await Promise.race([stopped, rebuild()]);
      if (signal.reason !== expired) signal.throwIfAborted();
      return undefined;
    } catch (error) {
      if (this.rebuildController !== controller || (signal.aborted && signal.reason !== expired))
        return signal.reason instanceof AuthorizationError ? signal.reason : new FinchError("obsolete_activation", "Join superseded");
      this.desired.clear();
      this.clearMuteState();
      this.screenSimulcastActive = false;
      this.clearDemandState();
      this.socket?.close(); this.dispose();
      this.setRecovery(error instanceof AuthorizationError ? "authority_required" : "exhausted");
      this.reportError(error);
      return error instanceof Error ? error : new FinchError("unknown_error", String(error));
    } finally {
      clearTimeout(timer);
      if (this.rebuildController === controller) {
        this.rebuildController = undefined;
        this.recovering = false;
      }
    }
  }
  leave() {
    return this.actionsInFlight.run('leave',{},()=>this.leaveOnce());
  }
  private stopLocalMedia() {
    this.releasePreview();
    this.releaseProcessing("camera"); this.releaseProcessing("mic");
    for (const track of [...this.pendingLocalTracks.values(), ...this.retained.values()]) stopLive(track);
    for (const producer of this.publications.values()) stopLive(producer.track);
    stopLive(this.outgoingScreen?.track);
  }
  private async leaveOnce() {
    this.rebuildController?.abort();
    this.rebuildController = undefined;
    ++this.recoveryEpoch;
    this.recovering = false;
    this.resumingSignal = this.replayingSignal = false;
    this.authorityRoute=undefined;
    this.desired.clear();
    this.clearMuteState();
    this.clearDemandState();
    this.lobbyWakePending = false;
    const joined = this.state === "joined";
    ++this.generation;
    this.stopLocalMedia();
    try {
      if (joined && this.socket?.readyState === WebSocket.OPEN) await this.request("leave");
    } finally {
      this.socket?.close(4008, "leave");
      this.dispose();
    }
  }
  private readonly announceLeaving = () => {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({method: "leaving"}));
  };
  private readonly leaveOnPageHide = (event: PageTransitionEvent) => {
    if (!event.persisted && this.state === "joined") this.socket?.close(4008, "leave");
  };
  private dispose(reason?: Error) {
    this.actionsInFlight.clear();
    this.gatewayPtime = 40;
    if (typeof window !== "undefined") {
      window.removeEventListener("beforeunload", this.announceLeaving);
      window.removeEventListener("pagehide", this.leaveOnPageHide);
    }
    this.releasePreview();
    this.releaseProcessing('camera');this.releaseProcessing('mic');
    this.resetSessionState();
    this.outgoingScreen?.close();this.outgoingScreen=undefined;this.forgetScreenRetries();this.successions.clear();
    if(this.announced.size){this.announced.clear();this.onPublications?.(this.getPublications());}
    this.closeRetiredAudio();
    this.exhaustedSubscriptions.clear();this.subscriptionEvictions.clear();this.clearEvictionTimers();this.policySelection.clear();this.policyStamps.clear();this.policyPaused.clear();this.senderDemand.clear();for(const timer of this.senderRetries.values())clearTimeout(timer);this.senderRetries.clear();this.serverDemandRevision=0;
    ++this.generation;
    this.lobbyWakePending = false;
    this.lobbyWake?.();
    this.resumeSettled?.();
    for(const id of this.layerSyncs.keys())this.clearDecoderLayer(id);
    this.keyframeRequests.clear();
    this.lastKeyFrameAt.clear();
    for(const id of [...this.videoMeters.keys(), ...this.meters.keys()])this.releaseActivityMeters(id);
    this.health.reset();
    this.sourceIntents.clear();
    this.sourceTails.clear();this.senderRepairs.clear();
    this.publishing.clear();
    this.tombstones.clear();
    this.subscriptions = Promise.resolve();
    this.pendingSubscriptions.clear();this.subscriptionAttempts.clear();
    for(const timer of this.consumeBatchTimers.values())clearTimeout(timer);
    this.consumeBatchTimers.clear();
    const supersededConsumers=[...this.consumeBatch.values()].flat();
    this.consumeBatch.clear();this.consumeRequestsInFlight.clear();
    const supersededError=new FinchError("obsolete_activation", "Media setup superseded");
    for(const queued of supersededConsumers)queued.reject(supersededError);
    for(const queued of this.resumeQueue.splice(0))queued.reject(supersededError);
    if (!this.recovering) { this.desired.clear(); this.clearMuteState(); this.clearDemandState(); }
    this.socket = undefined;
    this.resumeKey = undefined;
    if (!this.recovering) ++this.recoveryEpoch;
    this.pendingProducerCloses.clear();
    this.pendingConsumerCloses.clear();
    this.deferredPhantomReconcile = false;
    this.signalCursor = 0;
    this.authorityDeadline = 0;
    this.renewing = undefined;
    this.renewalController?.abort(new FinchError("obsolete_activation", "Renewal superseded"));
    clearTimeout(this.renewalTimer);clearTimeout(this.rosterSummaryTimer);this.rosterSummaryTimer=undefined;clearTimeout(this.participantsEmitTimer);this.participantsEmitTimer=undefined;
    for (const track of this.retained.values()) stopLive(track);
    this.retained.clear();
    for (const p of this.publications.values()) {p.close();stopLive(p.track);}
    for (const c of this.consumers.values()) c.close();
    this.pendingLocalTracks.clear();
    this.publications.clear();this.emitLocalTracks();this.onMediaHealth?.([]);
    this.consumers.clear();
    this.transports.dispose();
    this.negotiatedVideoCodecs = undefined; this.roomCodecsVersion = 0; this.receiveCapsSent = false; this.codecSwitches.clear(); if (!this.recovering) this.screenSimulcastActive = false;
    this.buffered = [];
    this.rejectPending(reason ?? new FinchError("connection_closed", "Connection closed"));
    this.change("closed");
  }
  private suspendPendingForResume(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      if (pending.requeue) {
        pending.requeue();
      } else if (pending.opId && (pending.method === 'produce' || pending.method === 'createTransport' || pending.method === 'consume' || pending.method === 'connectTransport' || pending.method === 'resume')) {
        this.deferredIdempotent.push({
          method: pending.method,
          data: pending.data,
          timeoutMs: pending.timeoutMs,
          opId: pending.opId,
          resolve: pending.resolve,
          reject: pending.reject,
        });
      } else {
        pending.reject(error);
      }
    }
    this.pending.clear();
  }
  private rejectPending(error: Error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const deferred of this.deferredIdempotent.splice(0)) {
      deferred.reject(error);
    }
  }

}

export {MeetingSession, attachTrack} from "./session.js";
export type {AdaptiveDeliveryController, AdaptiveDeliveryOptions, MeetingSnapshot, Participant, RemoteTrack, SessionCall, SessionMediaHealthRow} from "./session.js";

export type CallOptions = NonNullable<ConstructorParameters<typeof Call>[0]>;
