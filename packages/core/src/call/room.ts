import { CAPTIONS_OFF } from '../captions.js';
import type { DeliverySnapshot } from '../adaptive-delivery.js';
import type { Call as Engine, DailyState, Participant as RosterEntry, RemotePublication, State } from '../index.js';
import { memo } from './store.js';
import type { CallStatus, Role } from './types.js';
import { viewCaptions, viewDaily, viewData, viewRecording, viewStage, type NameOf } from './view.js';

type Recovery = Parameters<NonNullable<Engine['onRecoveryChange']>>[0];

const EMPTY: readonly never[] = Object.freeze([]);
const NO_DAILY: DailyState = Object.freeze({ messages: EMPTY, hands: EMPTY, reactions: EMPTY, polls: EMPTY, pinned: null });

function readEngine(engine: Engine) {
  return {
    daily: engine.daily, captions: engine.captions, transcription: engine.transcription, data: engine.roomData.state,
    stage: engine.sharedStage, speakers: engine.activeSpeakers(), quality: engine.connectionQuality().quality,
    actions: engine.grantedActions, connection: engine.localConnectionId, count: engine.rosterCount,
  };
}
type EngineState = ReturnType<typeof readEngine>;

const NOT_JOINED: EngineState = Object.freeze({
  daily: NO_DAILY, captions: CAPTIONS_OFF, transcription: undefined, data: { sequence: 0, channels: [] },
  stage: undefined, speakers: EMPTY, quality: 'unknown', actions: new Set<string>(), connection: undefined, count: 0,
});

export class Room {
  state: EngineState = NOT_JOINED;
  recovery: Recovery;
  roster: readonly RosterEntry[] = EMPTY;
  rosterIsFresh = false;
  publications: readonly RemotePublication[] = EMPTY;
  tracks: ReadonlyMap<string, MediaStreamTrack> = new Map();
  private names = new Map<string, string>();
  private namesVersion = 0;
  private deliveryTracks: DeliverySnapshot['remoteTracks'] = EMPTY;
  private readonly daily = memo((daily: DailyState, _names: number) => viewDaily(this.name, daily));
  private readonly data = memo((data: EngineState['data'], _names: number) => viewData(this.name, data));
  private readonly captions = memo(viewCaptions);
  private readonly recording = memo(viewRecording);
  private readonly stage = memo(viewStage);

  constructor(private readonly engine: Engine, private readonly changed: () => void) {
    let health = '';
    engine.onMediaHealth = rows => {
      const next = rows.map(({ id, state, attempts }) => `${id} ${state} ${attempts}`).join();
      if (next === health) return;
      health = next;
      changed();
    };
    engine.onRecoveryChange = recovery => { this.recovery = recovery; changed(); };
    engine.onParticipants = roster => { this.setRoster(roster); };
    engine.onPublications = publications => { this.publications = publications; changed(); };
    engine.onTrack = (track, id, connection) => { this.setTracks([...this.deliveryTracks.filter(row => row.id !== id), { id, track, connection }]); };
    engine.onTrackClosed = id => { this.setTracks(this.deliveryTracks.filter(row => row.id !== id)); };
    engine.onDaily = engine.onCaptions = engine.onTranscription = engine.onSharedStage = engine.onActiveSpeakers = changed;
    engine.onConnectionQuality = engine.onLocalTracks = engine.onActions = engine.roomData.onChange = changed;
  }

  readonly name: NameOf = (connection, userId) => this.names.get(connection) ?? userId;

  get joined(): boolean { return this.engine.state === 'joined' && this.recovery !== 'recovering'; }

  get role(): Role | undefined { return this.roster.find(entry => entry.connection === this.state.connection)?.role; }

  stateChanged(state: State): void {
    if (state !== 'closed') return;
    this.setTracks(EMPTY);
    this.rosterIsFresh = false;
  }

  refresh(status: CallStatus): void {
    if (status === 'joined' || (status === 'reconnecting' && this.engine.state === 'joined')) this.state = readEngine(this.engine);
    else if (status !== 'reconnecting') this.state = NOT_JOINED;
  }

  clear(): void {
    this.state = NOT_JOINED;
    this.roster = this.publications = EMPTY;
    this.rosterIsFresh = false;
    this.recovery = undefined;
    this.names.clear();
    this.namesVersion++;
  }

  view() {
    return {
      ...this.daily(this.state.daily, this.namesVersion),
      data: this.data(this.state.data, this.namesVersion),
      captions: this.captions(this.state.captions),
      recording: this.recording(this.state.transcription),
      stage: this.stage(this.state.stage, this.publications),
    };
  }

  delivery(): DeliverySnapshot {
    return {
      state: this.engine.state, recovery: this.recovery, publications: this.publications, sharedStage: this.state.stage,
      visibleCameraLimit: this.engine.visibleCameraLimit, remoteTracks: this.deliveryTracks,
    };
  }

  private setRoster(roster: readonly RosterEntry[]): void {
    this.roster = roster;
    this.rosterIsFresh = true;
    for (const { connection, name, subject } of roster) {
      if (this.names.get(connection) === (name || subject)) continue;
      this.names.set(connection, name || subject);
      this.namesVersion++;
    }
    this.changed();
  }

  private setTracks(tracks: DeliverySnapshot['remoteTracks']): void {
    this.deliveryTracks = tracks;
    this.tracks = new Map(tracks.map(({ id, track }) => [id, track]));
    this.changed();
  }
}
