import {
  computed,
  defineComponent,
  getCurrentInstance,
  h,
  inject,
  onMounted,
  onScopeDispose,
  onUnmounted,
  provide,
  reactive,
  shallowRef,
  toValue,
  watch,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
  type Plugin,
  type Ref,
} from "vue";
import {
  Call,
  ME,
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
  type VideoSource,
} from "@frappe/finch";

export * from "@frappe/finch";

const key: InjectionKey<Call> = Symbol("finch-call");
const provided = new WeakMap<object, Call>();

export function createCallPlugin(call = new Call(), options: { leaveOnUnmount?: boolean } = {}): Plugin {
  return {
    install(app) {
      app.provide(key, call);
      if (options.leaveOnUnmount ?? true) app.onUnmount(() => { void call.leave(); });
    },
  };
}

export function provideCall(call = new Call(), options: { leaveOnUnmount?: boolean } = {}): Call {
  const instance = getCurrentInstance();
  if (instance) provided.set(instance, call);
  provide(key, call);
  if (options.leaveOnUnmount ?? true) onUnmounted(() => { void call.leave(); });
  return call;
}

export function useCall(): Call {
  const instance = getCurrentInstance();
  const call = (instance && provided.get(instance)) ?? inject(key, undefined);
  if (!call) throw new Error("Install createCallPlugin() or call provideCall() first");
  return call;
}

export function useCallSelector<T>(
  selector: (snapshot: CallSnapshot) => T,
  equals: (previous: T, next: T) => boolean = Object.is,
): ComputedRef<T> {
  const call = useCall();
  const snapshot = shallowRef(call.snapshot);
  onScopeDispose(call.subscribe(() => { snapshot.value = call.snapshot; }));
  let last: { value: T } | undefined;
  return computed(() => {
    const next = selector(snapshot.value);
    if (!last || !equals(last.value, next)) last = { value: next };
    return last.value;
  });
}

type Keys<State> = Readonly<Record<keyof State, true>>;

function feature<State extends object, Actions extends object>(
  state: Readonly<Ref<State>>,
  keys: Keys<State>,
  actions: Actions,
): State & Actions {
  const fields: { [Name in keyof State]?: ComputedRef<State[Name]> } = {};
  for (const name in keys) fields[name] = computed(() => state.value[name]);
  // SAFETY: Keys<State> lists every field of State, and reactive() unwraps each computed ref to its value.
  return reactive({ ...fields, ...actions }) as State & Actions;
}

const INPUT = { enabled: true, pending: true, track: true, deviceId: true, error: true } as const;
const SCREEN = { enabled: true, pending: true, track: true, error: true } as const;
const SPEAKER = { deviceId: true, canSelect: true, blocked: true } as const;
const DEVICES = { mics: true, cameras: true, speakers: true } as const;
const CHAT = { messages: true, pinned: true, unreadCount: true } as const;
const CAPTIONS = { enabled: true, lines: true, problem: true } as const;
const CONNECTION = { quality: true, isRestoringMedia: true } as const;

export const useCallStatus = (): ComputedRef<CallStatus> => useCallSelector((snapshot) => snapshot.status);
export const useConnection = (): ConnectionState => feature(useCallSelector((snapshot) => snapshot.connection), CONNECTION, {});
export const useParticipants = (): ComputedRef<readonly Participant[]> => useCallSelector((snapshot) => snapshot.participants);
export const useLocalParticipant = (): ComputedRef<Participant | undefined> => useCallSelector((snapshot) => snapshot.localParticipant);
export const useParticipant = (participantId: MaybeRefOrGetter<string>): ComputedRef<Participant | undefined> =>
  useCallSelector((snapshot) => snapshot.participants.find(({ id }) => id === toValue(participantId)));

export const useMic = (): MicState & MicActions =>
  feature<MicState, MicActions>(useCallSelector((snapshot) => snapshot.mic), { ...INPUT, muted: true }, useCall().mic);
export const useCamera = (): CameraState & CameraActions =>
  feature<CameraState, CameraActions>(useCallSelector((snapshot) => snapshot.camera), INPUT, useCall().camera);
export const useScreen = (): ScreenState & ScreenActions =>
  feature<ScreenState, ScreenActions>(useCallSelector((snapshot) => snapshot.screen), SCREEN, useCall().screen);
export const useSpeaker = (): SpeakerState & SpeakerActions =>
  feature<SpeakerState, SpeakerActions>(useCallSelector((snapshot) => snapshot.speaker), SPEAKER, useCall().speaker);
export const useChat = (): ChatState & ChatActions =>
  feature<ChatState, ChatActions>(useCallSelector((snapshot) => snapshot.chat), CHAT, useCall().chat);
export const useCaptions = (): CaptionsState & CaptionsActions =>
  feature<CaptionsState, CaptionsActions>(useCallSelector((snapshot) => snapshot.captions), CAPTIONS, useCall().captions);

export function useDevices(): DeviceList & DeviceActions {
  const { devices } = useCall();
  onMounted(() => { void devices.refresh(); });
  return feature<DeviceList, DeviceActions>(useCallSelector((snapshot) => snapshot.devices), DEVICES, devices);
}

export const useHands = (): { readonly raised: readonly RaisedHand[] } & HandActions =>
  feature(useCallSelector(({ hands }) => ({ raised: hands }), (a, b) => a.raised === b.raised), { raised: true }, useCall().hands);
export const useReactions = (): { readonly recent: readonly Reaction[] } & ReactionActions =>
  feature(useCallSelector(({ reactions }) => ({ recent: reactions }), (a, b) => a.recent === b.recent), { recent: true }, useCall().reactions);
export const usePolls = (): { readonly polls: readonly Poll[] } & PollActions =>
  feature(useCallSelector(({ polls }) => ({ polls }), (a, b) => a.polls === b.polls), { polls: true }, useCall().polls);
export const useLobby = (): { readonly waiting: readonly LobbyEntry[] } & LobbyActions =>
  feature(useCallSelector(({ lobby }) => ({ waiting: lobby }), (a, b) => a.waiting === b.waiting), { waiting: true }, useCall().lobby);
export const useRecording = (): { readonly current?: RecordingState } & RecordingActions =>
  feature<{ readonly current?: RecordingState }, RecordingActions>(
    useCallSelector(({ recording }) => ({ current: recording }), (a, b) => a.current === b.current), { current: true }, useCall().recording);

export function useVideo(
  element: Readonly<Ref<HTMLVideoElement | null>>,
  participantId: MaybeRefOrGetter<string | typeof ME>,
  source: MaybeRefOrGetter<VideoSource | undefined> = "camera",
): void {
  const { video } = useCall();
  watch(
    [element, () => toValue(participantId), () => toValue(source)] as const,
    ([target, id, kind], _previous, onCleanup) => { if (target) onCleanup(video.attach(target, id, kind)); },
    { immediate: true, flush: "post" },
  );
}

export const Video = defineComponent(
  (props: { participant?: Participant; source?: VideoSource }) => {
    const element = shallowRef<HTMLVideoElement | null>(null);
    useVideo(element, () => props.participant?.id ?? ME, () => props.source);
    return () => h("video", { ref: element, autoplay: true, playsinline: true, muted: true });
  },
  { name: "Video", props: ["participant", "source"] },
);
