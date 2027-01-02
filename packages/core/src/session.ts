import {hasSuccessor,succeedIn} from './successors.js';
import type {TranscriptionState} from './engine.js';
import {CAPTIONS_OFF,type CaptionsState} from './captions.js';
import {
  createAdaptiveDeliveryManager,
  type AdaptiveDeliveryController,
  type AdaptiveDeliveryOptions,
} from "./adaptive-delivery.js";
export type { AdaptiveDeliveryController, AdaptiveDeliveryOptions } from "./adaptive-delivery.js";
import { Call, DEFAULT_VISIBLE_CAMERA_LIMIT, FinchError, type ActiveSpeaker, type CallOptions, type ConnectionQualitySnapshot, type State, type Source, type RemotePublication, type SharedStageState, type DailyState, type ReactionEmoji } from "./engine.js";
const EMPTY_ACTIVE_SPEAKERS: readonly ActiveSpeaker[] = Object.freeze([]);
const UNKNOWN_CONNECTION_QUALITY: ConnectionQualitySnapshot = Object.freeze({ quality: "unknown", score: 0 });
export interface Participant {
  readonly connection: string;
  readonly subject: string;
  readonly role?:import("./engine.js").ParticipantRole;
  readonly name?:string;
  readonly local?: boolean;
}
export interface RemoteTrack {
  readonly id: string;
  readonly track: MediaStreamTrack;
  readonly connection?: string;
}
export type SessionMediaHealthRow = Omit<ReturnType<Call['mediaHealth']>[number], 'packets'>;
export interface MeetingSnapshot {
  readonly lobbyRevision?:number;
  readonly admission?:import("./engine.js").AdmissionState;
  readonly state: State;
  readonly roomData?:import("./room-data.js").RoomDataState;
  readonly captions:CaptionsState;
  readonly transcription?:TranscriptionState;
  readonly daily:DailyState;
  readonly unreadChat:number;
  readonly recovery?: Parameters<NonNullable<Call['onRecoveryChange']>>[0];
  readonly mediaHealth: readonly SessionMediaHealthRow[];
  readonly activeSpeakers: readonly ActiveSpeaker[];
  readonly connectionQuality: ConnectionQualitySnapshot;
  readonly publications:readonly RemotePublication[];
  readonly participants: readonly Participant[];
  readonly localTracks: Readonly<Partial<Record<Source, MediaStreamTrack>>>;
  readonly mutedSources: Readonly<Partial<Record<"mic" | "camera", boolean>>>;
  readonly remoteTracks: readonly RemoteTrack[];
  readonly visibleCameraLimit: number;
  readonly sharedStage?: SharedStageState;
  readonly processorError?:import("./engine.js").ProcessorError;
  readonly error?: Error & { code?: string };
}
export type SessionCall = Partial<Pick<Call,'receiverDemandRevision'|'mediaHealth'|'onCaptions'|'toggleCaptions'|'onTranscription'|'toggleTranscription'|'toggleCapture'|'roomData'|'createPoll'|'votePoll'|'closePoll'|'pinChat'|'createProblemReport'|'setMuted'|'isMuted'|'rememberDevice'|'onActiveSpeakers'|'onConnectionQuality'>> & Pick<
  Call,
  | "moderateParticipant"
  | "onLobbyChanged" | "onAdmission" | "lobbySnapshot" | "decideLobby" | "admitAll" | "setRole"
  | "onDaily" | "sendChat" | "setHand" | "react"
  | "onRecoveryChange"
  | "onLocalTracks"
  | "onMediaHealth"
  | "state"
  | "connect"
  | "join"
  | "leave"
  | "preview" | "releasePreview" | "setProcessor" | "onProcessorError"
  | "publish"
  | "replaceInput"
  | "unpublish"
  | "onStateChange"
  | "onError"
  | "onTrack"
  | "onTrackClosed"
  | "onParticipants"
  | "onPublications"
  | "onSharedStage"
  | "restartIce"
  | "setReceiverDemand"
  | "setPins"
  | "inboundStats"
  | "visibleCameraLimit"
  | "sharedStage"
> & { preloadMedia?: Call["preloadMedia"] };
const EMPTY_LIST: readonly never[] = Object.freeze([]);
const EMPTY_DAILY: DailyState = Object.freeze({messages: EMPTY_LIST, hands: EMPTY_LIST, reactions: EMPTY_LIST, polls: EMPTY_LIST, pinned: null});
const closedBasePatch = () => ({
  daily: EMPTY_DAILY,
  unreadChat: 0,
  activeSpeakers: EMPTY_ACTIVE_SPEAKERS,
  connectionQuality: UNKNOWN_CONNECTION_QUALITY,
  participants: [],
  publications: [],
  localTracks: {},
  mutedSources: {},
  remoteTracks: [],
  sharedStage: undefined,
});
type SessionGrant = Parameters<Call["join"]>[0];
export class MeetingSession {
  private snapshot: MeetingSnapshot = Object.freeze({
    state: "idle",
    captions:CAPTIONS_OFF,
    daily:EMPTY_DAILY,unreadChat:0,
    mediaHealth: Object.freeze([]),
    activeSpeakers: EMPTY_ACTIVE_SPEAKERS,
    connectionQuality: UNKNOWN_CONNECTION_QUALITY,
    participants: Object.freeze([]),
    publications:Object.freeze([]),
    localTracks: Object.freeze({}),
    mutedSources: Object.freeze({}),
    remoteTracks: Object.freeze([]),
    visibleCameraLimit: DEFAULT_VISIBLE_CAMERA_LIMIT,
  });
  private listeners = new Set<() => void>();
  private busy = false;
  private chatOpen=false;
  private seenChat = new Set<string>();
  private unread = 0;
  private entered = false;
  private ownSubject?: string;
  private resetChat() {
    this.seenChat.clear();
    this.unread = 0;
    this.entered = false;
    this.ownSubject = undefined;
  }
  private speakerId='';
  private readonly delivery: ReturnType<typeof createAdaptiveDeliveryManager>;
  get speakerSupported(){return typeof HTMLMediaElement!=='undefined' && 'setSinkId' in HTMLMediaElement.prototype;}
  async selectSpeaker(deviceId:string){
    if(!this.speakerSupported)throw new FinchError('unsupported_output','Speaker selection is unavailable');
    return this.action(async()=>{
      const tracks=this.snapshot.remoteTracks.map(t=>t.track),elements=tracks.flatMap(t=>[...(trackElements.get(t)??[])]),old=this.speakerId;
      try{for(const element of elements)await element.setSinkId(deviceId);}
      catch(error){await Promise.allSettled(elements.map(element=>element.setSinkId(old)));throw error;}
      this.speakerId=deviceId;for(const track of tracks)trackSinks.set(track,deviceId);
    });
  }
  private deviceChangeBound = false;
  private bindDeviceChange(active: boolean) {
    if (typeof navigator === "undefined" || !navigator.mediaDevices || this.deviceChangeBound === active) return;
    navigator.mediaDevices[active ? "addEventListener" : "removeEventListener"]?.("devicechange", this.deviceChange);
    this.deviceChangeBound = active;
  }
  private deviceChange=()=>{void this.devices().then(async devices=>{
    for(const source of ['mic','camera'] as const){const track=this.snapshot.localTracks[source],id=track?.getSettings().deviceId;if(track&&id&&!devices.some(d=>d.deviceId===id))await this.selectDevice(source,'');}
    if(this.speakerId&&!devices.some(d=>d.kind==='audiooutput'&&d.deviceId===this.speakerId))await this.selectSpeaker('');
  }).catch(this.reportError);};
  private activation = 0;
  async toggleCaptions(enabled:boolean){
    if(!this.call.toggleCaptions)throw new FinchError('captions_unavailable','Caption processing is unavailable');
    return this.call.toggleCaptions(enabled);
  }
  async toggleTranscription(enabled:boolean){
    if(!this.call.toggleTranscription)throw new FinchError('transcription_unavailable','Transcription is unavailable');
    return this.call.toggleTranscription(enabled);
  }
  async toggleCapture(enabled:boolean,outputs?:import('./engine.js').CaptureOutputs){
    if(!this.call.toggleCapture)throw new FinchError('capture_unavailable','Capture is unavailable');
    return this.call.toggleCapture(enabled,outputs);
  }
  get roomData(){if(!this.call.roomData)throw new FinchError("unsupported_data","Room data unavailable");return this.call.roomData;}
  private readonly call: SessionCall;
  constructor(callOrOptions: SessionCall | CallOptions = new Call()) {
    const call = this.call = "state" in callOrOptions ? callOrOptions : new Call(callOrOptions);
    this.entered = call.state === "joined";
    call.onCaptions=captions=>this.update({captions});
    call.onTranscription=transcription=>this.update({transcription});
    if(call.roomData)call.roomData.onChange=roomData=>this.update({roomData});
    call.onProcessorError=processorError=>this.update({processorError});
    call.onLobbyChanged=()=>this.update({lobbyRevision:(this.snapshot.lobbyRevision??0)+1});
    call.onAdmission=admission=>this.update({admission});
    call.onDaily = daily => {
      for (const message of daily.messages) {
        if (this.seenChat.has(message.id)) continue;
        this.seenChat.add(message.id);
        if (this.entered && !this.chatOpen && message.subject !== this.ownSubject) this.unread++;
      }
      this.update({daily, unreadChat: this.unread});
    };
    call.onRecoveryChange = recovery => this.update({recovery, unreadChat: this.unread});
    const withMuted = (patch: Partial<MeetingSnapshot>) => { const mutedSources = this.syncMutedSources(); return mutedSources ? {...patch, mutedSources} : patch; };
    call.onLocalTracks = localTracks => this.update(withMuted({localTracks}));
    call.onMediaHealth = mediaHealth => {
      const prev = this.snapshot.mediaHealth;
      if (prev.length === mediaHealth.length && prev.every((r, i) => {
        const n = mediaHealth[i];
        return r.id === n.id && r.state === n.state && r.attempts === n.attempts && r.expectedActivity === n.expectedActivity;
      })) return;
      this.update({mediaHealth: Object.freeze(mediaHealth.map(({id, state, attempts, expectedActivity}) => Object.freeze({id, state, attempts, expectedActivity})))});
    };
    call.onActiveSpeakers = speakers => {
      const prev = this.snapshot.activeSpeakers;
      if (prev.length === speakers.length && prev.every((s, i) => s.connection === speakers[i].connection && s.producerId === speakers[i].producerId)) return;
      this.update({ activeSpeakers: Object.freeze(speakers.map(s => Object.freeze({ connection: s.connection, producerId: s.producerId }))) });
    };
    call.onConnectionQuality = q => {
      if (this.snapshot.connectionQuality.quality !== q.quality || this.snapshot.connectionQuality.score !== q.score)
        this.update({ connectionQuality: Object.freeze({ quality: q.quality, score: q.score }) });
    };
    call.onStateChange = (state) => {
      if (state === "joined") { this.entered = true; this.bindDeviceChange(true); this.update(withMuted({ state, visibleCameraLimit: this.visibleCameraLimit })); return; }
      else if (state === "closed") {
        this.bindDeviceChange(false);
        this.update({
          ...closedBasePatch(),
          state,
          roomData: undefined, captions: CAPTIONS_OFF, transcription: undefined, admission: undefined,
          visibleCameraLimit: DEFAULT_VISIBLE_CAMERA_LIMIT,
        });
        return;
      }
      this.update({ state });
    };
    call.onError = (error) => this.reportError(error);
    call.onSharedStage = (sharedStage) => this.update({ sharedStage });
    call.onPublications=(publications)=>this.update({publications});
    call.onParticipants = (participants) => {
      this.ownSubject = participants.find(participant => participant.local)?.subject ?? this.ownSubject;
      this.update({ participants });
    };
    call.onTrack = (track, id, connection) => {
      trackSinks.set(track,this.speakerId);
      this.update({
        remoteTracks: [
          ...this.snapshot.remoteTracks.filter((t) => t.id !== id),
          { track, id, connection },
        ],
      });
    };
    call.onTrackClosed = (id) =>
      this.update({
        remoteTracks: this.snapshot.remoteTracks.filter((t) => t.id !== id),
      });
    this.delivery = createAdaptiveDeliveryManager({
      getSnapshot: this.getSnapshot,
      subscribe: this.subscribe,
      currentRevision: () => this.call.receiverDemandRevision ?? 0,
      sendReceiverDemand: (revision, selection) => this.call.setReceiverDemand(revision, selection),
      sendPins: (pins) => this.call.setPins(pins),
      reportError: this.reportError,
    });
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(patch: Partial<MeetingSnapshot>) {
    this.snapshot = Object.freeze({
      ...this.snapshot,
      ...patch,
      publications: patch.publications ? Object.freeze(patch.publications.map(p => Object.freeze({ ...p }))) : this.snapshot.publications,
      participants: patch.participants ? Object.freeze([...patch.participants]) : this.snapshot.participants,
      localTracks: patch.localTracks ? Object.freeze({ ...patch.localTracks }) : this.snapshot.localTracks,
      mutedSources: patch.mutedSources ? Object.freeze({ ...patch.mutedSources }) : this.snapshot.mutedSources,
      remoteTracks: patch.remoteTracks ? Object.freeze([...patch.remoteTracks]) : this.snapshot.remoteTracks,
      visibleCameraLimit: patch.visibleCameraLimit ?? this.snapshot.visibleCameraLimit,
      sharedStage: "sharedStage" in patch ? patch.sharedStage : this.snapshot.sharedStage,
    });
    for (const listener of this.listeners) {
      try { listener(); }
      catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }
  reportError = (error: unknown) =>
    this.update({
      error:
        error instanceof Error
          ? error
          : new FinchError("unknown_error", String(error)),
    });
  clearError(): void { if (this.snapshot.error) this.update({ error: undefined }); }
  private async action<T>(fn: () => Promise<T>) {
    const activation=this.activation;
    try {
      return await fn();
    } catch (e) {
      if(activation===this.activation)this.reportError(e);
      throw e;
    }
  }
  moderateParticipant(subject:string,kind:'remove_participant'|'ban_subject'){return this.action(()=>this.call.moderateParticipant(subject,kind));}
  lobbySnapshot(){return this.call.lobbySnapshot();}
  decideLobby(decision:'admit'|'deny',entries:readonly import('./engine.js').LobbyEntry[]){return this.action(()=>this.call.decideLobby(decision,entries));}
  admitAll(){return this.action(()=>this.call.admitAll());}
  setRole(subject:string,role:'member'|'cohost'){return this.action(()=>this.call.setRole(subject,role));}
  createProblemReport(){return this.call.createProblemReport!();}
  createPoll(question:string,options:readonly string[]){return this.action(()=>this.call.createPoll!(question,options));}
  votePoll(poll:string,option:number){return this.action(()=>this.call.votePoll!(poll,option));}
  closePoll(poll:string){return this.action(()=>this.call.closePoll!(poll));}
  pinChat(message:string|null){return this.action(()=>this.call.pinChat!(message));}
  sendChat(text:string){return this.action(()=>this.call.sendChat(text));}
  setHand(raised:boolean,connection?:string){return this.action(()=>this.call.setHand(raised,connection));}
  react(emoji:ReactionEmoji){return this.action(()=>this.call.react(emoji));}
  setChatOpen(open:boolean){this.chatOpen=open;if(open){this.unread=0;this.update({unreadChat:0});}}
  setReceiverDemand(...args:Parameters<Call['setReceiverDemand']>){return this.action(()=>this.delivery.manualDemand(...args));}
  setPins(...args:Parameters<Call['setPins']>){return this.action(()=>this.delivery.setPins(...args));}
  createAdaptiveDelivery(options?: AdaptiveDeliveryOptions): AdaptiveDeliveryController {
    return this.delivery.create(options);
  }
  get visibleCameraLimit(){return this.call.visibleCameraLimit ?? DEFAULT_VISIBLE_CAMERA_LIMIT;}
  preloadMedia(...args: Parameters<Call["preloadMedia"]>) {
    return this.call.preloadMedia?.(...args);
  }
  private joining?: {url:string; grant:SessionGrant | Promise<SessionGrant>; work:Promise<void>};

  join(url: string, grant: SessionGrant | Promise<SessionGrant>) {
    const pending=this.joining;
    if(pending?.url===url && (pending.grant===grant ||
      ('token' in grant && 'token' in pending.grant && JSON.stringify(grant)===JSON.stringify(pending.grant))))return pending.work;
    if(this.busy)return this.joinOnce(url,grant);
    const work=this.joinOnce(url,grant);
    this.joining={url,grant,work};
    const clear=()=>{if(this.joining?.work===work)this.joining=undefined;};
    void work.then(clear,clear);
    return work;
  }
  private async joinOnce(url: string, grant: SessionGrant | Promise<SessionGrant>) {
    if (
      this.busy || this.snapshot.recovery === "recovering" ||
      (this.snapshot.state !== "idle" && this.snapshot.state !== "closed")
    ) {
      void Promise.resolve(grant).catch(() => {});
      throw new FinchError("invalid_state", "Leave before joining");
    }
    this.busy = true;
    this.resetChat();
    this.delivery.onJoinStart();
    const activation = ++this.activation;
    this.update({ error: undefined, recovery: undefined, sharedStage: undefined });
    try {
      await this.action(async () => {
        let resolvedGrant: Parameters<Call["join"]>[0];
        try {
          [resolvedGrant] = await Promise.all([
            Promise.resolve(grant),
            this.call.connect(url),
          ]);
        } catch (error) {
          if (activation === this.activation) await this.call.leave().catch(() => {});
          throw error;
        }
        if (activation !== this.activation) {
          throw new FinchError(
            "activation_cancelled",
            "Activation was cancelled",
          );
        }
        await this.call.join(resolvedGrant);
        if (activation !== this.activation) { this.bindDeviceChange(false); throw new FinchError("activation_cancelled", "Activation was cancelled"); }
        this.bindDeviceChange(true);
        this.update({ visibleCameraLimit: this.visibleCameraLimit, sharedStage: this.call.sharedStage });
      });
    } finally {
      if (activation === this.activation) this.busy = false;
    }
  }
  setProcessor(...args:Parameters<Call["setProcessor"]>){return this.action(()=>this.call.setProcessor(...args));}
  preview(source:"mic"|"camera",deviceId?:string){return this.action(()=>this.call.preview(source,deviceId));}
  releasePreview(){this.call.releasePreview();}
  private syncMutedSources(): Partial<Record<"mic" | "camera", boolean>> | undefined {
    if (!this.call.isMuted) return undefined;
    const prev = this.snapshot.mutedSources, next: Partial<Record<"mic" | "camera", boolean>> = {};
    for (const s of ["mic", "camera"] as const) {
      if (this.call.isMuted(s)) next[s] = true;
      else if (prev[s] === false) next[s] = false;
    }
    return prev.mic !== next.mic || prev.camera !== next.camera ? next : undefined;
  }
  setMuted(source: "mic" | "camera", muted: boolean) {
    return this.action(async () => {
      if (!this.call.setMuted) throw new FinchError("unsupported", "Soft-mute is not supported by this call implementation");
      let result: boolean | undefined;
      try { return (result = Boolean(await this.call.setMuted(source, muted))); }
      finally {
        const synced = this.syncMutedSources();
        if (synced) this.update({ mutedSources: synced });
        else if (!this.call.isMuted && result !== undefined && this.snapshot.mutedSources[source] !== result)
          this.update({ mutedSources: { ...this.snapshot.mutedSources, [source]: result } });
      }
    });
  }
  async setSource(source: Source, enabled: boolean, deviceId?: string) {
    return this.action(async () => {
      if (!enabled) {
        await this.call.unpublish(source);
        const tracks = this.snapshot.localTracks[source] !== undefined ? { ...this.snapshot.localTracks } : undefined;
        if (tracks) delete tracks[source];
        const mutedSources = source !== "screen" && this.snapshot.mutedSources[source] !== undefined ? { ...this.snapshot.mutedSources } : undefined;
        if (mutedSources && source !== "screen") delete mutedSources[source];
        if (tracks || mutedSources) this.update(tracks && mutedSources ? { localTracks: tracks, mutedSources } : tracks ? { localTracks: tracks } : { mutedSources });
        return;
      }
      const activation=this.activation;
      const track = await this.call.publish(source, deviceId);
      if(activation!==this.activation)throw new FinchError("activation_cancelled","Capture was cancelled");
      track.addEventListener(
        "ended",
        () => {
          if (this.snapshot.localTracks[source] === track) {
            const tracks = { ...this.snapshot.localTracks };
            delete tracks[source];
            this.update({ localTracks: tracks });
          }
        },
        { once: true },
      );
      if (this.snapshot.localTracks[source] !== track) {
        this.update({
          localTracks: { ...this.snapshot.localTracks, [source]: track },
        });
      }
    });
  }
  async selectDevice(source: "mic" | "camera", deviceId: string) {
    await this.action(async () => {
      const live = this.snapshot.localTracks[source] !== undefined;
      if (!live && this.call.rememberDevice) await this.call.rememberDevice(source, deviceId);
      else if (this.snapshot.state === "joined") await this.call.replaceInput(source, deviceId);
      else await this.call.preview(source, deviceId);
    });
  }
  async devices() {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return [];
    return this.action(() => navigator.mediaDevices.enumerateDevices());
  }
  leave = () => {
    this.joining=undefined;
    this.delivery.onLeave();
    this.bindDeviceChange(false);
    this.activation++;
    this.busy = false;
    this.resetChat();
    this.update({...closedBasePatch(), recovery: undefined, mediaHealth: []});
    return this.action(() => this.call.leave());
  };
  restartIce = () => this.action(() => this.call.restartIce());
  inboundStats = () => this.call.inboundStats();
  mediaHealth = () => this.call.mediaHealth?.() ?? [];
}
const playbackDocuments = new WeakMap<Document, { add: (resume: (interaction: boolean) => void) => () => void }>();
function ownPlaybackEvents(document: Document, resume: (interaction: boolean) => void) {
  let owner = playbackDocuments.get(document);
  if (!owner) {
    const attachments = new Set<(interaction: boolean) => void>();
    const interaction = (event: Event) => {
      if (event.isTrusted) for (const run of attachments) run(true);
    };
    const lifecycle = () => {
      if (document.visibilityState === 'visible') for (const run of attachments) run(false);
    };
    const window = document.defaultView;
    const listen = (remove: boolean) => {
      const method = remove ? 'removeEventListener' : 'addEventListener';
      document[method]('pointerdown', interaction, true);
      document[method]('keydown', interaction, true);
      document[method]('visibilitychange', lifecycle);
      document[method]('resume', lifecycle);
      window?.[method]('pageshow', lifecycle);
    };
    listen(false);
    owner = { add(run) {
      attachments.add(run);
      return () => {
        attachments.delete(run);
        if (!attachments.size) { listen(true); playbackDocuments.delete(document); }
      };
    } };
    playbackDocuments.set(document, owner);
  }
  return owner.add(resume);
}
const trackSinks=new WeakMap<MediaStreamTrack,string>();
const trackElements=new WeakMap<MediaStreamTrack,Set<HTMLMediaElement>>();
const playbackOwners = new WeakMap<HTMLMediaElement, () => void>();
export function attachTrack(
  element: HTMLMediaElement,
  track: MediaStreamTrack,
  onError: (error: unknown) => void,
  onBlocked?: (blocked: boolean) => void,
): () => void {
  playbackOwners.get(element)?.();
  const kept = succeedIn(element, track), stream = kept ?? new MediaStream([track]);
  let detached = false, pending = false, blocked = false;
  const current = () => !detached && element.srcObject === stream && track.readyState !== 'ended';
  const play = async () => {
    if (!current() || pending) return;
    pending = true;
    try {
      await element.play();
      if (current()) { blocked = false; onBlocked?.(false); }
    } catch (error) {
      if (current()) {
        blocked = typeof error === 'object' && error !== null && 'name' in error && error.name === 'NotAllowedError';
        onBlocked?.(blocked);
        onError(error);
      }
    } finally { pending = false; }
  };
  const release = element.ownerDocument ? ownPlaybackEvents(element.ownerDocument, interaction => {
    if (blocked || (!interaction && element.paused)) void play();
  }) : () => {};
  const detach = () => {
    if (detached) return;
    detached = true;
    trackElements.get(track)?.delete(element);
    release();
    track.removeEventListener?.('ended', detach);
    if (playbackOwners.get(element) !== detach) return;
    playbackOwners.delete(element);
    const clear = () => { if (element.srcObject === stream && !playbackOwners.has(element)) { element.pause(); element.srcObject = null; } };
    if (hasSuccessor(track)) queueMicrotask(clear); else clear();
  };
  const elements=trackElements.get(track)??new Set();elements.add(element);trackElements.set(track,elements);
  const sink=trackSinks.get(track);if(sink&&'setSinkId' in element)void element.setSinkId(sink).catch(onError);
  if (!kept) element.srcObject = stream;
  playbackOwners.set(element, detach);
  track.addEventListener?.('ended', detach, {once:true});
  onBlocked?.(false);
  void play();
  return detach;
}
