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
  const committedRef = useRef<{ hasValue: true; value: T } | { hasValue: false }>({
    hasValue: false,
  });
  const [getSelection, getServerSelection] = useMemo(() => {
    let hasMemo = false;
    let memoSnapshot: MeetingSnapshot;
    let memoSelection: T;
    const select = (nextSnapshot: MeetingSnapshot): T => {
      if (!hasMemo) {
        hasMemo = true;
        memoSnapshot = nextSnapshot;
        const nextSelection = selector(nextSnapshot);
        const committed = committedRef.current;
        if (committed.hasValue && equals(committed.value, nextSelection)) {
          memoSelection = committed.value;
          return memoSelection;
        }
        memoSelection = nextSelection;
        return nextSelection;
      }
      if (Object.is(memoSnapshot, nextSnapshot)) {
        return memoSelection;
      }
      const nextSelection = selector(nextSnapshot);
      if (equals(memoSelection, nextSelection)) {
        memoSnapshot = nextSnapshot;
        return memoSelection;
      }
      memoSnapshot = nextSnapshot;
      memoSelection = nextSelection;
      return nextSelection;
    };
    return [
      () => select(session.getSnapshot()),
      () => select(session.getSnapshot()),
    ];
  }, [session, selector, equals]);
  const value = useSyncExternalStore(session.subscribe, getSelection, getServerSelection);
  useEffect(() => {
    committedRef.current = { hasValue: true, value };
  }, [value]);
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
