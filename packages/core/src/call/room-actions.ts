import type { Call as Engine, CaptureOutputs, DataPolicy as EnginePolicy, DataValue as EngineValue } from '../index.js';
import { CallError } from './errors.js';
import type {
  AdvancedActions, ChatActions, DataActions, DiagnosticsActions, HandActions, LobbyEntry, MediaHealth, ModerationActions, PollActions, Publication,
  ReactionActions, RecordingActions,
} from './types.js';
import { viewEntry, viewMessage, viewPoll, type NameOf } from './view.js';

export type Run = <T>(work: () => Promise<T>) => Promise<T>;

interface Context {
  readonly engine: Engine;
  readonly run: Run;
  readonly name: NameOf;
}

const done = async (work: Promise<unknown>): Promise<void> => { await work; };

export function chatActions({ engine, run, name }: Context, markRead: () => void): ChatActions {
  return Object.freeze<ChatActions>({
    send: (text: string) => run(async () => viewMessage(name, await engine.sendChat(text))),
    pin: (messageId: string) => run(() => done(engine.pinChat(messageId))),
    unpin: () => run(() => done(engine.pinChat(null))),
    markRead,
  });
}

export const handActions = ({ engine, run }: Context): HandActions => Object.freeze<HandActions>({
  raise: () => run(() => done(engine.setHand(true))),
  lower: (participantId?: string) => run(() => done(engine.setHand(false, participantId))),
});

export const reactionActions = ({ engine, run }: Context): ReactionActions => Object.freeze<ReactionActions>({
  send: emoji => run(() => done(engine.react(emoji))),
});

export const pollActions = ({ engine, run, name }: Context): PollActions => Object.freeze<PollActions>({
  create: ({ question, options }) => run(async () => viewPoll(name, await engine.createPoll(question, options))),
  vote: (pollId, optionIndex) => run(() => done(engine.votePoll(pollId, optionIndex))),
  close: pollId => run(() => done(engine.closePoll(pollId))),
});

export const moderationActions = ({ engine, run }: Context): ModerationActions => Object.freeze<ModerationActions>({
  remove: userId => run(() => done(engine.moderateParticipant(userId, 'remove_participant'))),
  ban: userId => run(() => done(engine.moderateParticipant(userId, 'ban_subject'))),
  setRole: (userId, role) => run(() => done(engine.setRole(userId, role))),
});

export const recordingActions = ({ engine, run }: Context): RecordingActions => Object.freeze<RecordingActions>({
  start: (outputs: CaptureOutputs) => run(() => done(engine.toggleCapture(true, outputs))),
  stop: () => run(() => done(engine.toggleCapture(false))),
});

const copyValue = (value: unknown): EngineValue => {
  // SAFETY: callers pass DataValue, and a structured clone of it is a mutable DataValue.
  return structuredClone(value) as EngineValue;
};
const copyPolicy = (policy: unknown): EnginePolicy => {
  // SAFETY: callers pass DataPolicy, and a structured clone of it is a mutable DataPolicy.
  return structuredClone(policy) as EnginePolicy;
};

export const dataActions = ({ engine, run, name }: Context): DataActions => Object.freeze<DataActions>({
  load: () => run(() => engine.roomData.sync()),
  configure: (channel, policy) => run(() => done(engine.roomData.configure(channel, copyPolicy(policy)))),
  write: (channel, value, options = {}) => run(async () => viewEntry(name, await engine.roomData.write({ channel, value: copyValue(value), ...options }))),
  remove: (channel, key) => run(() => done(engine.roomData.write({ channel, key, value: null, remove: true }))),
});

export async function decideLobby(engine: Engine, decision: 'admit' | 'deny', entries: LobbyEntry | readonly LobbyEntry[]): Promise<void> {
  const list = 'id' in entries ? [entries] : entries;
  for (let offset = 0; offset < list.length; offset += 100) {
    const batch = list.slice(offset, offset + 100).map(entry => ({ ...entry, connection: '', subject: entry.userId }));
    await engine.decideLobby(decision, batch);
  }
}

function publications(engine: Engine): readonly Publication[] {
  return engine.getPublications().flatMap(({ id, connection, source, paused }) =>
    connection === undefined || source === undefined ? [] : [{ id, participantId: connection, source, paused: paused ?? false }]);
}

export const diagnosticsActions = ({ engine, run }: Context): DiagnosticsActions => Object.freeze<DiagnosticsActions>({
  health: () => engine.mediaHealth().flatMap(({ id, state, attempts }): MediaHealth[] => {
    const owner = engine.mediaOwner(id);
    return owner ? [{ participantId: owner.connection, source: owner.source, state, attempts }] : [];
  }),
  inboundStats: () => run(async () => {
    const owners = new Map(publications(engine).map(publication => [publication.id, publication]));
    return (await engine.inboundStats()).flatMap(({ producerId, active, packetsReceived, bytesReceived, framesDecoded, totalAudioEnergy }) => {
      const owner = owners.get(producerId);
      return owner
        ? [{ participantId: owner.participantId, source: owner.source, paused: !active, packetsReceived, bytesReceived, framesDecoded, totalAudioEnergy }]
        : [];
    });
  }),
  createReport: () => run(() => engine.createProblemReport()),
});

export const advancedActions = ({ engine, run }: Context, setLayerDemand: AdvancedActions['setLayerDemand']): AdvancedActions => Object.freeze<AdvancedActions>({
  preload: rtpCapabilities => run(() => {
    if (rtpCapabilities !== undefined && (typeof rtpCapabilities !== 'object' || rtpCapabilities === null))
      throw new CallError('invalid_request', 'rtpCapabilities must be an object');
    return done(engine.preloadMedia(rtpCapabilities ?? undefined));
  }),
  renew: () => run(() => engine.renew()),
  restartIce: () => run(() => done(engine.restartIce())),
  publications: () => publications(engine),
  setLayerDemand: demand => run(() => setLayerDemand(demand)),
});
