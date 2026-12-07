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
import { MeetingSession, attachTrack } from "@finch/core";
export { MeetingSession } from "@finch/core";
export { DEFAULT_VISIBLE_CAMERA_LIMIT } from "@finch/core";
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
} from "@finch/core";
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
export function useMeeting() {
  const session = useContext(Context);
  if (!session) throw new Error("MeetingProvider is required");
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

export { REACTION_EMOJI } from "@finch/core";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "@finch/core";

export type { ParticipantRole, AdmissionState, LobbyEntry, LobbyState } from "@finch/core";

export type {DeviceStorage,LocalInput,MediaProcessor,ProcessorContext,ProcessorError} from "@finch/core";

export type { RoomDataState, DataEntry, DataPolicy, DataValue, DataWrite, DataDelta } from "@finch/core";
