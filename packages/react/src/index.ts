import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
  type RefCallback,
  type VideoHTMLAttributes,
} from "react";
import {
  Call,
  ME,
  type CallOptions,
  type CallSnapshot,
  type CallStatus,
  type CameraActions,
  type CameraState,
  type CaptionsActions,
  type CaptionsState,
  type ChatActions,
  type ChatState,
  type ConnectionState,
  type DeviceActions,
  type DeviceList,
  type HandActions,
  type LobbyActions,
  type LobbyEntry,
  type MicActions,
  type MicState,
  type Participant,
  type Poll,
  type PollActions,
  type RaisedHand,
  type Reaction,
  type ReactionActions,
  type RecordingActions,
  type RecordingState,
  type ScreenActions,
  type ScreenState,
  type SpeakerActions,
  type SpeakerState,
  type Unsubscribe,
  type VideoSource,
} from "@frappe/finch";

export * from "@frappe/finch";

const Context = createContext<Call | null>(null);

export function CallProvider({
  call: given,
  options,
  leaveOnUnmount = true,
  children,
}: {
  call?: Call;
  options?: CallOptions;
  leaveOnUnmount?: boolean;
  children?: ReactNode;
}): ReactElement {
  const [call] = useState(() => given ?? new Call(options));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (leaveOnUnmount) queueMicrotask(() => { if (!mounted.current) void call.leave(); });
    };
  }, [call, leaveOnUnmount]);
  return createElement(Context.Provider, { value: call }, children);
}

export function useCall(): Call {
  const call = useContext(Context);
  if (!call) throw new Error("Wrap this component in <CallProvider>");
  return call;
}

export function useCallSelector<T>(
  selector: (snapshot: CallSnapshot) => T,
  equals: (previous: T, next: T) => boolean = Object.is,
): T {
  const call = useCall();
  const committed = useRef<{ value: T } | undefined>(undefined);
  const select = useMemo(() => {
    let last: { snapshot: CallSnapshot; value: T } | undefined;
    return () => {
      const { snapshot } = call;
      if (last?.snapshot === snapshot) return last.value;
      const next = selector(snapshot), previous = last ?? committed.current;
      const value = previous && equals(previous.value, next) ? previous.value : next;
      last = { snapshot, value };
      return value;
    };
  }, [call, selector, equals]);
  const value = useSyncExternalStore(call.subscribe, select, select);
  useEffect(() => { committed.current = { value }; }, [value]);
  return value;
}

const selectStatus = (snapshot: CallSnapshot) => snapshot.status;
const selectConnection = (snapshot: CallSnapshot) => snapshot.connection;
const selectParticipants = (snapshot: CallSnapshot) => snapshot.participants;
const selectLocalParticipant = (snapshot: CallSnapshot) => snapshot.localParticipant;
const selectMic = (snapshot: CallSnapshot) => snapshot.mic;
const selectCamera = (snapshot: CallSnapshot) => snapshot.camera;
const selectScreen = (snapshot: CallSnapshot) => snapshot.screen;
const selectSpeaker = (snapshot: CallSnapshot) => snapshot.speaker;
const selectDevices = (snapshot: CallSnapshot) => snapshot.devices;
const selectChat = (snapshot: CallSnapshot) => snapshot.chat;
const selectHands = (snapshot: CallSnapshot) => snapshot.hands;
const selectReactions = (snapshot: CallSnapshot) => snapshot.reactions;
const selectPolls = (snapshot: CallSnapshot) => snapshot.polls;
const selectLobby = (snapshot: CallSnapshot) => snapshot.lobby;
const selectCaptions = (snapshot: CallSnapshot) => snapshot.captions;
const selectRecording = (snapshot: CallSnapshot) => snapshot.recording;

const useJoined = <State extends object, Actions extends object>(state: State, actions: Actions): State & Actions =>
  useMemo(() => ({ ...state, ...actions }), [state, actions]);

export const useCallStatus = (): CallStatus => useCallSelector(selectStatus);
export const useConnection = (): ConnectionState => useCallSelector(selectConnection);
export const useParticipants = (): readonly Participant[] => useCallSelector(selectParticipants);
export const useLocalParticipant = (): Participant | undefined => useCallSelector(selectLocalParticipant);
export const useParticipant = (participantId: string): Participant | undefined =>
  useCallSelector((snapshot) => snapshot.participants.find(({ id }) => id === participantId));

export const useMic = (): MicState & MicActions => useJoined(useCallSelector(selectMic), useCall().mic);
export const useCamera = (): CameraState & CameraActions => useJoined(useCallSelector(selectCamera), useCall().camera);
export const useScreen = (): ScreenState & ScreenActions => useJoined(useCallSelector(selectScreen), useCall().screen);
export const useSpeaker = (): SpeakerState & SpeakerActions => useJoined(useCallSelector(selectSpeaker), useCall().speaker);
export const useChat = (): ChatState & ChatActions => useJoined(useCallSelector(selectChat), useCall().chat);
export const useCaptions = (): CaptionsState & CaptionsActions => useJoined(useCallSelector(selectCaptions), useCall().captions);

export function useDevices(): DeviceList & DeviceActions {
  const { devices } = useCall();
  useEffect(() => { void devices.refresh(); }, [devices]);
  return useJoined(useCallSelector(selectDevices), devices);
}

export function useHands(): { readonly raised: readonly RaisedHand[] } & HandActions {
  const raised = useCallSelector(selectHands), { hands } = useCall();
  return useMemo(() => ({ raised, ...hands }), [raised, hands]);
}

export function useReactions(): { readonly recent: readonly Reaction[] } & ReactionActions {
  const recent = useCallSelector(selectReactions), { reactions } = useCall();
  return useMemo(() => ({ recent, ...reactions }), [recent, reactions]);
}

export function usePolls(): { readonly polls: readonly Poll[] } & PollActions {
  const polls = useCallSelector(selectPolls), { polls: actions } = useCall();
  return useMemo(() => ({ polls, ...actions }), [polls, actions]);
}

export function useLobby(): { readonly waiting: readonly LobbyEntry[] } & LobbyActions {
  const waiting = useCallSelector(selectLobby), { lobby } = useCall();
  return useMemo(() => ({ waiting, ...lobby }), [waiting, lobby]);
}

export function useRecording(): { readonly current?: RecordingState } & RecordingActions {
  const current = useCallSelector(selectRecording), { recording } = useCall();
  return useMemo(() => ({ current, ...recording }), [current, recording]);
}

export function useVideo(participantId: string | typeof ME, source: VideoSource = "camera"): RefCallback<HTMLVideoElement> {
  const { video } = useCall();
  const stop = useRef<Unsubscribe | undefined>(undefined);
  return useCallback((element: HTMLVideoElement | null) => {
    stop.current?.();
    stop.current = element ? video.attach(element, participantId, source) : undefined;
  }, [video, participantId, source]);
}

export function Video({
  participant,
  source,
  ...props
}: { participant?: Participant; source?: VideoSource } & Omit<VideoHTMLAttributes<HTMLVideoElement>, "src">): ReactElement {
  const ref = useVideo(participant?.id ?? ME, source);
  return createElement("video", { autoPlay: true, playsInline: true, muted: true, ...props, ref });
}
