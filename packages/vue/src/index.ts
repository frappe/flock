import {
  computed,
  inject,
  provide,
  shallowRef,
  onMounted,
  onUnmounted,
  onScopeDispose,
  watch,
  type ComputedRef,
  type InjectionKey,
  type Plugin,
  type Ref,
} from "vue";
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
const key: InjectionKey<MeetingSession> = Symbol("flock");
export function createMeetingPlugin(session = new MeetingSession()): Plugin {
  return {
    install(app) {
      app.provide(key, session);
      app.onUnmount(() => {
        void session.leave().catch(session.reportError);
      });
    },
  };
}
export function provideMeeting(session = new MeetingSession()) {
  provide(key, session);
  onUnmounted(() => {
    void session.leave().catch(session.reportError);
  });
  return session;
}
export function useMeetingSession(): MeetingSession {
  const session = inject(key);
  if (!session) throw new Error("Meeting plugin or provideMeeting is required");
  return session;
}
export function useMeetingSelector<T>(
  selector: (snapshot: MeetingSnapshot) => T,
  equals: (prev: T, next: T) => boolean = Object.is,
): ComputedRef<T> {
  const session = useMeetingSession();
  const snapshot = shallowRef(session.getSnapshot());
  const stop = session.subscribe(() => {
    snapshot.value = session.getSnapshot();
  });
  onScopeDispose(stop);
  let hasValue = false;
  let current: T;
  return computed<T>(() => {
    const next = selector(snapshot.value);
    if (hasValue && equals(current, next)) return current;
    hasValue = true;
    current = next;
    return next;
  });
}
export function useMeeting() {
  const session = useMeetingSession();
  const snapshot = shallowRef(session.getSnapshot());
  const stop = session.subscribe(
    () => (snapshot.value = session.getSnapshot()),
  );
  onScopeDispose(stop);
  return { session, snapshot };
}
export function useTrack(
  element: Ref<HTMLMediaElement | null>,
  track: Ref<MediaStreamTrack | undefined>,
) {
  let detach: ReturnType<typeof attachTrack> | undefined;
  onMounted(() => {
    const stop = watch(
      [element, track],
      () => {
        detach?.();detach=undefined;
        if (element.value && track.value)
          detach = attachTrack(element.value, track.value, () => {});
      },
      { immediate: true },
    );
    onScopeDispose(stop);
  });
  onUnmounted(() => detach?.());
}

export { REACTION_EMOJI } from "@frappe/finch";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "@frappe/finch";

export type { ParticipantRole, AdmissionState, LobbyEntry, LobbyState } from "@frappe/finch";

export type {DeviceStorage,LocalInput,MediaProcessor,ProcessorContext,ProcessorError} from "@frappe/finch";

export type { RoomDataState, DataEntry, DataPolicy, DataValue, DataWrite, DataDelta } from "@frappe/finch";
