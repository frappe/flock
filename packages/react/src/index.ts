import {
  createContext,
  createElement,
  useContext,
  useEffect,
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
  equals: (a: T, b: T) => boolean = Object.is,
): T {
  const session = useMeetingSession();
  const selectorRef = useRef(selector);
  const equalsRef = useRef(equals);
  selectorRef.current = selector;
  equalsRef.current = equals;
  const cacheRef = useRef<{
    snapshot: MeetingSnapshot;
    selector: (snapshot: MeetingSnapshot) => T;
    value: T;
  } | null>(null);
  const getSelection = () => {
    const snapshot = session.getSnapshot();
    const currentSelector = selectorRef.current;
    const cache = cacheRef.current;
    if (cache && cache.snapshot === snapshot && cache.selector === currentSelector) {
      return cache.value;
    }
    const next = currentSelector(snapshot);
    if (cache && equalsRef.current(cache.value, next)) {
      cache.snapshot = snapshot;
      cache.selector = currentSelector;
      return cache.value;
    }
    cacheRef.current = { snapshot, selector: currentSelector, value: next };
    return next;
  };
  return useSyncExternalStore(session.subscribe, getSelection, getSelection);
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
