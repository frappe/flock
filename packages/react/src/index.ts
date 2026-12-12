import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { MeetingSession, attachTrack, type MeetingSnapshot } from "@frappe/finch";
export { MeetingSession } from "@frappe/finch";
export { DEFAULT_VISIBLE_CAMERA_LIMIT } from "@frappe/finch";
export type {
  CallOptions,
  JoinGrant,
  SessionIdentity,
  MeetingSnapshot,
  Caption,
  CaptionEvent,
  CaptionStatus,
  CaptionsState,
  Participant,
  RemoteTrack,
  RemotePublication,
  SharedStageState,
} from "@frappe/finch";
const Context = createContext<MeetingSession | null>(null);
export function MeetingProvider({
  session: initial,
  children,
}: {
  session?: MeetingSession;
  children?: ReactNode;
}) {
  const [session] = useState(() => initial ?? new MeetingSession());
  useEffect(
    () => () => {
      void session.leave().catch(session.reportError);
    },
    [session],
  );
  return createElement(Context.Provider, { value: session }, children);
}
export function useMeetingSession(): MeetingSession {
  const session = useContext(Context);
  if (!session) throw new Error("MeetingProvider is required");
  return session;
}
export function useMeetingSelector<T>(
  selector: (snapshot: MeetingSnapshot) => T,
  equals: (prev: T, next: T) => boolean = Object.is,
): T {
  const session = useMeetingSession();
  const committed = useRef<{ has: true; value: T } | { has: false }>({ has: false });
  const getSelection = useMemo(() => {
    let memo: { snapshot: MeetingSnapshot; value: T } | undefined;
    return () => {
      const snapshot = session.getSnapshot();
      if (memo && Object.is(memo.snapshot, snapshot)) return memo.value;
      const next = selector(snapshot);
      const value = memo
        ? (equals(memo.value, next) ? memo.value : next)
        : committed.current.has && equals(committed.current.value, next) ? committed.current.value : next;
      memo = { snapshot, value };
      return value;
    };
  }, [session, selector, equals]);
  const value = useSyncExternalStore(session.subscribe, getSelection, getSelection);
  useEffect(() => { committed.current = { has: true, value }; }, [value]);
  return value;
}
export function useMeeting() {
  const session = useMeetingSession();
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  return { session, snapshot };
}
export function useTrack(track: MediaStreamTrack | undefined) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (track && ref.current) return attachTrack(ref.current, track, () => {});
  }, [track]);
  return ref;
}

export { REACTION_EMOJI } from "@frappe/finch";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "@frappe/finch";

export type { ParticipantRole, AdmissionState, LobbyEntry, LobbyState } from "@frappe/finch";

export type {DeviceStorage,LocalInput,MediaProcessor,ProcessorContext,ProcessorError} from "@frappe/finch";

export type { RoomDataState, DataEntry, DataPolicy, DataValue, DataWrite, DataDelta } from "@frappe/finch";
