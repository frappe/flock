import { AuthorizationError, Call as Engine, type JoinGrant as EngineGrant } from '../index.js';
import { unrefTimer } from '../timers.js';
import { CallError, cancelled, endReasonOf, toCallError } from './errors.js';
import { LocalInput, type Phase } from './inputs.js';
import { AudioPlayback } from './playback.js';
import {
  advancedActions, chatActions, dataActions, decideLobby, diagnosticsActions, handActions, moderationActions, pollActions, reactionActions,
  recordingActions, type Run,
} from './room-actions.js';
import { Room } from './room.js';
import { Emitter, memo, sameShape, Store, type Writable } from './store.js';
import { VideoTiles } from './tiles.js';
import {
  ME, type AdvancedActions, type CallEvents, type CallOptions, type CallSnapshot, type CallStatus, type CameraActions, type CaptionsActions,
  type ChatActions, type DataActions, type DeviceActions, type DeviceList, type DiagnosticsActions, type EndReason, type GrantRequest, type HandActions,
  type InputActions, type JoinGrant, type JoinOptions, type LobbyActions, type LobbyEntry, type MicActions, type ModerationActions, type Participant, type PollActions,
  type ReactionActions, type RecordingActions, type ScreenActions, type ScreenState, type SpeakerActions, type Unsubscribe, type VideoActions,
  type VideoSource,
} from './types.js';
import { buildParticipants, permissionsOf, viewDevices, viewMessage, viewReaction } from './view.js';

interface Attempt {
  readonly options: JoinOptions;
  readonly controller: AbortController;
  waiting: boolean;
  joined: boolean;
}

const EMPTY: readonly never[] = Object.freeze([]);
const LOBBY_INTERVAL_MS = 600;
const LOBBY_BACKOFF_MS = 2000;
const idle = () => {};

function isIssuedGrant(grant: JoinGrant): grant is JoinGrant & EngineGrant {
  return [grant.token, 'project' in grant && grant.project, 'room' in grant && grant.room, 'session' in grant && grant.session]
    .every(part => typeof part === 'string' && part !== '') && 'incarnation' in grant && Number.isInteger(grant.incarnation);
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { reject(cancelled('The call was left')); };
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort); });
  });
}

function engineOptions(options: CallOptions, freshGrant: (reason: 'renew' | 'reconnect', signal?: AbortSignal) => Promise<EngineGrant>, sourceOf: (producerId: string) => { participantId: string; source: 'mic' | 'camera' | 'screen' } | undefined) {
  const { deviceStorage, relay = 'auto', onRtpReceiver } = options;
  return {
    videoCodec: options.videoCodec,
    audioPtime: options.audioPacketMs,
    requestTimeoutMs: options.requestTimeoutMs,
    onRtpSender: options.onRtpSender,
    iceTransportPolicy: relay === 'auto' ? undefined : 'relay',
    turnTransport: relay === 'auto' ? undefined : relay,
    recovery: { reconnectBudgetMs: options.reconnectTimeoutMs, freshGrant },
    deviceStorage: deviceStorage && {
      get: (source: 'mic' | 'camera') => deviceStorage.get(source),
      set: (source: 'mic' | 'camera', deviceId: string) => deviceStorage.set(source, deviceId),
    },
    onRtpReceiver: onRtpReceiver && ((receiver: RTCRtpReceiver, { producerId }: { producerId: string }) => {
      const media = sourceOf(producerId);
      if (!media) throw new CallError('invalid_state', 'The media has no known sender');
      onRtpReceiver(receiver, media);
    }),
  } as const;
}

export class Call {
  private readonly engine: Engine;
  private readonly room: Room;
  private readonly store: Store;
  private readonly emitter = new Emitter<CallEvents>();
  private readonly micInput: LocalInput;
  private readonly cameraInput: LocalInput;
  private readonly playback: AudioPlayback;
  private readonly tiles: VideoTiles;
  private readonly clientId: string;
  private attempt?: Attempt;
  private end?: EndReason;
  private error?: CallError;
  private leaving?: Promise<void>;
  private engineErrors: unknown[] = [];
  private version = 0;
  private lastStatus: CallStatus = 'idle';
  private phaseWaiters: Array<() => void> = [];
  private participants: readonly Participant[] = EMPTY;
  private present?: ReadonlyMap<string, Participant>;
  private seen?: { messages: Set<string>; reactions: Set<string> };
  private unread = 0;
  private screenPending = 0;
  private screenError?: CallError;
  private lastScreen: ScreenState = Object.freeze({ enabled: false, pending: false });
  private deviceList: DeviceList = viewDevices([]);
  private watchingDevices = false;
  private lobbyEntries: readonly LobbyEntry[] = EMPTY;
  private lobbyLoad?: Promise<void>;
  private lobbyStale = false;
  private lobbyNextLoad = 0;
  private captionsWanted = false;
  private canModerate = false;

  readonly mic: MicActions;
  readonly camera: CameraActions;
  readonly screen: ScreenActions;
  readonly speaker: SpeakerActions;
  readonly devices: DeviceActions;
  readonly video: VideoActions;
  readonly chat: ChatActions;
  readonly hands: HandActions;
  readonly reactions: ReactionActions;
  readonly polls: PollActions;
  readonly captions: CaptionsActions;
  readonly recording: RecordingActions;
  readonly data: DataActions;
  readonly lobby: LobbyActions;
  readonly moderation: ModerationActions;
  readonly diagnostics: DiagnosticsActions;
  readonly advanced: AdvancedActions;
  readonly subscribe: (listener: () => void) => Unsubscribe;
  readonly on = this.emitter.on;

  constructor(private readonly options: CallOptions = {}) {
    this.clientId = options.clientId ?? globalThis.crypto.randomUUID();
    this.engine = new Engine(engineOptions(options, (reason, signal) => this.freshGrant(reason, signal), id => this.mediaOf(id)));
    const { engine } = this, touch = () => this.touch();
    this.store = new Store(() => this.settle());
    this.subscribe = this.store.subscribe;
    this.room = new Room(engine, touch);
    this.listen();
    const inputs = { engine, phase: () => this.phase(), nextPhase: () => new Promise<void>(resolve => { this.phaseWaiters.push(resolve); }), changed: touch };
    this.micInput = new LocalInput('mic', inputs);
    this.cameraInput = new LocalInput('camera', inputs);
    this.playback = new AudioPlayback(options.playAudio ?? true, touch);
    this.tiles = new VideoTiles({
      engine,
      delivery: () => this.room.delivery(),
      subscribe: listener => this.store.subscribe(listener),
      participant: id => id === ME ? this.snapshot.localParticipant : this.snapshot.participants.find(participant => participant.id === id),
      localTrack: source => engine.localTracks()[source],
      failed: error => this.fail(error),
    }, { maxCameras: options.maxCameras, pauseWhenHidden: options.pauseVideoWhenHidden });
    const context = { engine, run: this.run, name: this.room.name };
    this.mic = this.micActions();
    this.camera = this.cameraActions();
    this.screen = this.screenActions();
    this.speaker = this.speakerActions();
    this.devices = Object.freeze({ refresh: () => this.run(() => this.refreshDevices()) });
    this.video = this.videoActions();
    this.chat = chatActions(context, () => { this.unread = 0; touch(); });
    this.hands = handActions(context);
    this.reactions = reactionActions(context);
    this.polls = pollActions(context);
    this.captions = this.captionsActions();
    this.recording = recordingActions(context);
    this.data = dataActions(context);
    this.lobby = this.lobbyActions();
    this.moderation = moderationActions(context);
    this.diagnostics = diagnosticsActions(context);
    this.advanced = advancedActions(context, demand => this.tiles.setDemand(demand));
  }

  get snapshot(): CallSnapshot { return this.buildSnapshot(this.version); }

  readonly join = (options: JoinOptions): Promise<void> => this.run(() => this.startJoin(options));

  readonly leave = (): Promise<void> => this.run(async () => {
    const { attempt } = this;
    this.releaseDevices();
    if (!attempt) {
      this.engine.releasePreview();
      return this.leaving;
    }
    this.finish('left');
    attempt.controller.abort();
    const work = this.engine.leave().catch(idle).finally(() => { if (this.leaving === work) this.leaving = undefined; });
    this.leaving = work;
    return work;
  });

  readonly clearError = (): void => {
    this.error = undefined;
    this.touch();
  };

  private readonly run: Run = work => {
    const { attempt } = this;
    const result = (async () => {
      try {
        return await work();
      } catch (cause) {
        const error = attempt && this.attempt !== attempt ? cancelled('The call ended') : toCallError(cause);
        this.fail(error);
        throw error;
      } finally {
        this.touch();
      }
    })();
    result.catch(idle);
    return result;
  };

  private status(): CallStatus {
    const { attempt } = this;
    if (!attempt) return this.end ? 'ended' : 'idle';
    if (!attempt.joined) return attempt.waiting ? 'waiting' : 'joining';
    return this.room.joined ? 'joined' : 'reconnecting';
  }

  private phase(): Phase {
    const status = this.status();
    return status === 'joined' ? 'live' : status === 'reconnecting' ? 'paused' : 'local';
  }

  private touch(): void {
    this.version++;
    this.store.touch();
  }

  private fail(cause: unknown): void {
    const error = toCallError(cause);
    if (error.code === 'cancelled') return;
    this.error = error;
    this.emitter.emit('error', { error });
    this.touch();
  }

  private mediaOf(id: string) {
    const publication = this.room.publications.find(row => row.id === id);
    return publication?.connection && publication.source ? { participantId: publication.connection, source: publication.source } : undefined;
  }

  private listen(): void {
    const { engine } = this;
    engine.onStateChange = state => {
      if (state === 'joined' && this.attempt) {
        this.attempt.joined = true;
        this.attempt.waiting = false;
      }
      this.room.stateChanged(state);
      this.touch();
    };
    engine.onAdmission = admission => {
      if (this.attempt) this.attempt.waiting = admission.status === 'waiting';
      this.touch();
    };
    engine.onError = error => {
      this.engineErrors.push(error);
      this.touch();
    };
    engine.onProcessorError = ({ source, cause }) => { this.emitter.emit('processorFailed', { source, cause }); };
    engine.onLobbyChanged = () => { if (this.canModerate) void this.loadLobby(); };
  }

  private async requestGrant(attempt: Attempt, reason: GrantRequest['reason'], signal: AbortSignal): Promise<EngineGrant> {
    const grant = await abortable(attempt.options.getGrant({ reason, clientId: this.clientId, signal }), signal);
    if (!isIssuedGrant(grant)) throw new CallError('invalid_request', 'getGrant() must return the grant from Flock unchanged');
    return grant;
  }

  private async freshGrant(reason: 'renew' | 'reconnect', signal = new AbortController().signal): Promise<EngineGrant> {
    const { attempt } = this;
    if (!attempt) throw new AuthorizationError('obsolete_activation', 'The call was left');
    try {
      return await this.requestGrant(attempt, reason, signal);
    } catch (error) {
      if (error instanceof CallError && error.code === 'access_denied') throw new AuthorizationError('access_denied', error.message);
      throw error;
    }
  }

  private async startJoin(options: JoinOptions): Promise<void> {
    if (this.attempt) throw new CallError('invalid_state', 'Leave before joining again');
    const attempt: Attempt = { options, controller: new AbortController(), waiting: false, joined: false };
    this.attempt = attempt;
    this.end = this.error = undefined;
    this.engineErrors = [];
    this.present = this.seen = undefined;
    this.unread = 0;
    this.room.clear();
    for (const [input, wanted] of [[this.micInput, options.mic], [this.cameraInput, options.camera]] as const) {
      if (wanted === true) input.enable().catch(idle);
      if (wanted === false) input.disable().catch(idle);
    }
    this.touch();
    try {
      if (this.leaving) {
        await this.leaving;
        this.room.clear();
      }
      this.tiles.joining();
      await this.connect(attempt);
    } catch (cause) {
      if (this.attempt !== attempt) throw cancelled('The call was left');
      const error = toCallError(cause);
      if (error.detail === 'lobby_denied') {
        this.releaseDevices();
        this.finish('denied', error);
      } else {
        this.attempt = undefined;
        this.room.clear();
        this.wakeInputs();
      }
      throw error;
    }
  }

  private async connect(attempt: Attempt): Promise<void> {
    const { signal } = attempt.controller;
    const grant = await this.requestGrant(attempt, 'join', signal);
    signal.throwIfAborted();
    if (!grant.signaling_url) throw new CallError('invalid_request', 'The grant does not name a signaling URL. Set FLOCK_SIGNALING_URL on the Flock server.');
    await this.engine.connect(grant.signaling_url);
    signal.throwIfAborted();
    await this.engine.join(grant);
    signal.throwIfAborted();
  }

  private finish(reason: EndReason, error?: CallError): void {
    this.attempt = undefined;
    this.end = reason;
    this.error = error;
    this.captionsWanted = false;
    this.screenError = undefined;
    this.lobbyEntries = EMPTY;
    this.tiles.left();
    this.room.clear();
    this.emitter.emit('ended', error ? { reason, error } : { reason });
    this.touch();
  }

  private releaseDevices(): void {
    this.micInput.release();
    this.cameraInput.release();
  }

  private wakeInputs(): void {
    this.micInput.wake();
    this.cameraInput.wake();
  }

  private settle(): void {
    this.version++;
    const errors = this.engineErrors;
    this.engineErrors = [];
    if (this.attempt?.joined && this.engine.state === 'closed' && !this.engine.restoring) {
      const error = errors.length ? toCallError(errors.at(-1)) : undefined;
      this.releaseDevices();
      this.finish(endReasonOf(error), error);
    } else for (const error of errors.map(cause => toCallError(cause))) if (this.attempt || error.detail !== 'connection_closed') this.fail(error);
    this.statusSettled();
    const { participants, pinnedIds } = this.snapshot;
    this.playback.sync(participants);
    this.tiles.sync(participants);
    if (this.tiles.pinnedIds !== pinnedIds) this.version++;
    if (this.status() === 'joined') this.announce(participants);
  }

  private statusSettled(): void {
    const status = this.status(), previous = this.lastStatus;
    if (status === previous) return;
    this.lastStatus = status;
    for (const resolve of this.phaseWaiters.splice(0)) resolve();
    if (status === 'joined') this.entered(previous === 'reconnecting');
    if (status !== 'joined') this.canModerate = false;
    if (status === 'reconnecting' && this.engine.state !== 'joined') this.present = undefined;
    this.emitter.emit('statusChanged', { status, previous });
  }

  private entered(again: boolean): void {
    if (again) {
      this.tiles.rejoined();
      if (this.attempt?.options.resumeDevices === false) {
        this.micInput.dropUnlessLive();
        this.cameraInput.dropUnlessLive();
      }
      if (this.captionsWanted && !this.engine.captions.enabled) void this.captions.enable();
    } else this.refreshDevices().catch(idle);
    this.wakeInputs();
  }

  private announce(participants: readonly Participant[]): void {
    const canModerate = this.snapshot.can.moderate;
    if (canModerate && !this.canModerate) void this.loadLobby();
    if (!canModerate) this.lobbyEntries = EMPTY;
    this.canModerate = canModerate;
    if (this.room.rosterIsFresh) this.announcePeople(participants);
    const { messages, reactions } = this.room.state.daily;
    const reactionKey = (row: (typeof reactions)[number]) => `${row.connection} ${row.time} ${row.emoji}`;
    const { seen } = this;
    this.seen = { messages: new Set([...(seen?.messages ?? []), ...messages.map(row => row.id)]), reactions: new Set(reactions.map(reactionKey)) };
    if (!seen) return;
    const own = this.snapshot.localParticipant?.userId;
    for (const row of messages) {
      if (seen.messages.has(row.id)) continue;
      if (row.subject !== own) this.unread++;
      this.version++;
      this.emitter.emit('chatMessage', { message: viewMessage(this.room.name, row) });
    }
    for (const row of reactions) if (!seen.reactions.has(reactionKey(row))) this.emitter.emit('reaction', { reaction: viewReaction(this.room.name, row) });
  }

  private announcePeople(participants: readonly Participant[]): void {
    const before = this.present, now = new Map<string, Participant>();
    for (const participant of participants) if (!participant.isLocal) now.set(participant.id, participant);
    this.present = now;
    if (!before) return;
    for (const [id, participant] of now) if (!before.has(id)) this.emitter.emit('participantJoined', { participant });
    for (const [id, participant] of before) if (!now.has(id)) this.emitter.emit('participantLeft', { participant });
  }

  private loadLobby(): Promise<void> {
    this.lobbyStale = true;
    return this.lobbyLoad ??= this.pollLobby();
  }

  private async pollLobby(): Promise<void> {
    try {
      while (this.lobbyStale && this.status() === 'joined') {
        const wait = this.lobbyNextLoad - performance.now();
        if (wait > 0) await new Promise(resolve => { unrefTimer(setTimeout(resolve, wait)); });
        else await this.fetchLobby();
      }
    } finally {
      this.lobbyLoad = undefined;
    }
  }

  private async fetchLobby(): Promise<void> {
    const { attempt } = this;
    this.lobbyStale = false;
    this.lobbyNextLoad = performance.now() + LOBBY_INTERVAL_MS;
    try {
      const { waiting } = await this.engine.lobbySnapshot();
      if (this.attempt === attempt) this.setLobby(waiting.map(({ id, revision, subject, name, role }) =>
        Object.freeze({ id, revision, userId: subject, name: name || subject, role })));
    } catch (cause) {
      const error = toCallError(cause);
      if (error.detail === 'rate_limited') {
        this.lobbyStale = true;
        this.lobbyNextLoad = performance.now() + LOBBY_BACKOFF_MS;
      } else if (this.attempt === attempt && this.status() === 'joined') this.fail(error);
    }
  }

  private setLobby(entries: readonly LobbyEntry[]): void {
    this.lobbyEntries = entries.length ? Object.freeze(entries) : EMPTY;
    this.touch();
  }

  private async refreshDevices(): Promise<DeviceList> {
    if (typeof navigator === 'undefined' || !('mediaDevices' in navigator)) return this.deviceList;
    const { mediaDevices } = navigator;
    if (!this.watchingDevices) {
      this.watchingDevices = true;
      mediaDevices.addEventListener('devicechange', () => { void this.run(() => this.devicesChanged()); });
    }
    this.deviceList = viewDevices(await mediaDevices.enumerateDevices());
    this.touch();
    return this.deviceList;
  }

  private async devicesChanged(): Promise<void> {
    const { mics, cameras, speakers } = await this.refreshDevices();
    const ids = (devices: DeviceList['mics']) => new Set(devices.map(device => device.id));
    const { deviceId } = this.playback.state();
    if (deviceId && !ids(speakers).has(deviceId)) await this.playback.setDevice('');
    await this.micInput.replaceMissingDevice(ids(mics));
    await this.cameraInput.replaceMissingDevice(ids(cameras));
  }

  private async enableInput(input: LocalInput): Promise<void> {
    await input.enable();
    await this.refreshDevices();
  }

  private inputActions(input: LocalInput): InputActions {
    const { run } = this;
    return {
      enable: () => run(() => this.enableInput(input)),
      disable: () => run(() => input.disable()),
      setDevice: deviceId => run(() => input.setDevice(deviceId)),
      setProcessor: processor => run(() => input.setProcessor(processor)),
    };
  }

  private micActions(): MicActions {
    const input = this.micInput, mute = () => this.run(() => input.mute());
    const unmute = () => this.run(async () => {
      await input.unmute();
      await this.refreshDevices();
    });
    return Object.freeze<MicActions>({ ...this.inputActions(input), mute, unmute, toggleMute: () => input.muted ? unmute() : mute() });
  }

  private cameraActions(): CameraActions {
    const input = this.cameraInput;
    return Object.freeze<CameraActions>({
      ...this.inputActions(input),
      toggle: () => this.run(() => input.state().enabled || input.state().pending ? input.disable() : this.enableInput(input)),
    });
  }

  private screenActions(): ScreenActions {
    const start = async (optimizeFor: 'text' | 'motion') => {
      if (this.status() !== 'joined') throw new CallError('invalid_state', 'Join before sharing the screen');
      this.screenPending++;
      this.screenError = undefined;
      this.touch();
      try {
        const track = await this.engine.publish('screen');
        if ('contentHint' in track) track.contentHint = optimizeFor === 'motion' ? 'motion' : 'detail';
      } catch (cause) {
        this.screenError = toCallError(cause, 'device');
        throw this.screenError;
      } finally {
        this.screenPending--;
      }
    };
    return Object.freeze<ScreenActions>({
      start: (options = {}) => this.run(() => start(options.optimizeFor ?? 'text')),
      stop: () => this.run(() => this.engine.unpublish('screen')),
    });
  }

  private screenState(): ScreenState {
    const track = this.engine.localTracks().screen;
    const next: Writable<ScreenState> = { enabled: track !== undefined, pending: this.screenPending > 0 };
    if (track) next.track = track;
    if (this.screenError) next.error = this.screenError;
    if (!sameShape(this.lastScreen, next)) this.lastScreen = Object.freeze(next);
    return this.lastScreen;
  }

  private speakerActions(): SpeakerActions {
    const { deviceStorage } = this.options;
    void (async () => {
      try {
        const deviceId = await deviceStorage?.get('speaker');
        if (deviceId && !this.playback.state().deviceId) this.playback.useDevice(deviceId);
      } catch {}
    })();
    return Object.freeze<SpeakerActions>({
      resume: () => this.run(() => this.playback.resume()),
      setDevice: deviceId => this.run(async () => {
        await this.playback.setDevice(deviceId);
        try { await deviceStorage?.set('speaker', deviceId); } catch {}
      }),
    });
  }

  private videoActions(): VideoActions {
    return Object.freeze<VideoActions>({
      attach: (element: HTMLVideoElement, participantId: string | typeof ME, source: VideoSource = 'camera') => this.tiles.attach(element, participantId, source),
      pin: (participantId: string) => this.run(() => this.tiles.pin(participantId, true)),
      unpin: (participantId: string) => this.run(() => this.tiles.pin(participantId, false)),
    });
  }

  private captionsActions(): CaptionsActions {
    const set = (enabled: boolean) => this.run(async () => {
      this.captionsWanted = enabled;
      try {
        await this.engine.toggleCaptions(enabled);
      } catch (error) {
        if (this.status() === 'joined') this.captionsWanted = false;
        throw error;
      }
    });
    return Object.freeze<CaptionsActions>({ enable: () => set(true), disable: () => set(false) });
  }

  private lobbyActions(): LobbyActions {
    const decide = (decision: 'admit' | 'deny') => (entries: LobbyEntry | readonly LobbyEntry[]) => this.run(async () => {
      await decideLobby(this.engine, decision, entries);
      const decided = new Set([entries].flat().map(entry => entry.id));
      this.setLobby(this.lobbyEntries.filter(entry => !decided.has(entry.id)));
      void this.loadLobby();
    });
    return Object.freeze<LobbyActions>({
      admit: decide('admit'),
      deny: decide('deny'),
      admitAll: () => this.run(async () => {
        await this.engine.admitAll();
        this.setLobby(EMPTY);
        void this.loadLobby();
      }),
    });
  }

  private readonly buildSnapshot = memo((_version: number): CallSnapshot => {
    const { room, engine } = this, status = this.status();
    room.refresh(status);
    const { state, role } = room, mic = this.micInput.state(), camera = this.cameraInput.state(), screen = this.screenState();
    const muted = this.micInput.muted;
    this.participants = this.buildParticipants(
      status === 'joined' || status === 'reconnecting' ? room.roster : EMPTY, room.publications, room.tracks, state.speakers, state.daily.hands,
      state.connection, mic, muted, camera, screen,
    );
    const view = room.view();
    return Object.freeze({
      status,
      endReason: this.end,
      error: this.error,
      role,
      can: this.permissions(state.actions, role),
      localParticipant: this.participants.find(participant => participant.isLocal),
      participants: this.participants,
      participantCount: Math.max(state.count, this.participants.length),
      activeSpeakerIds: this.speakerIds(state.speakers),
      stage: view.stage,
      pinnedIds: this.tiles.pinnedIds,
      mic: this.micView(mic, muted),
      camera,
      screen,
      speaker: this.playback.state(),
      devices: this.deviceList,
      chat: this.chatView(view.messages, view.pinned, this.unread),
      hands: view.hands,
      reactions: view.reactions,
      polls: view.polls,
      lobby: this.lobbyEntries,
      captions: view.captions,
      recording: view.recording,
      data: view.data,
      connection: this.connectionView(state.quality, status === 'reconnecting' || (engine.state === 'joined' && room.recovery === 'media_pending')),
    });
  });

  private readonly buildParticipants = memo((
    roster: Room['roster'], publications: Room['publications'], tracks: Room['tracks'], speakers: Room['state']['speakers'],
    hands: Room['state']['daily']['hands'], connection: string | undefined, mic: ReturnType<LocalInput['state']>, muted: boolean,
    camera: ReturnType<LocalInput['state']>, screen: ScreenState,
  ) => buildParticipants({ roster, publications, tracks, speakers, hands }, { connection, mic, muted, camera, screen }, this.participants));
  private readonly permissions = memo(permissionsOf);
  private readonly speakerIds = memo((speakers: Room['state']['speakers']) => Object.freeze([...new Set(speakers.map(speaker => speaker.connection))]));
  private readonly micView = memo((mic: ReturnType<LocalInput['state']>, muted: boolean) => Object.freeze({ ...mic, muted }));
  private readonly chatView = memo((messages: CallSnapshot['chat']['messages'], pinned: CallSnapshot['chat']['pinned'], unreadCount: number) =>
    Object.freeze(pinned ? { messages, pinned, unreadCount } : { messages, unreadCount }));
  private readonly connectionView = memo((quality: CallSnapshot['connection']['quality'], isRestoringMedia: boolean) => Object.freeze({ quality, isRestoringMedia }));
}
