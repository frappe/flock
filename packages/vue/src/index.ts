import {
  inject,
  provide,
  shallowRef,
  onMounted,
  onUnmounted,
  onScopeDispose,
  watch,
  type InjectionKey,
  type Plugin,
  type Ref,
} from "vue";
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
export function useMeeting() {
  const session = inject(key);
  if (!session) throw new Error("Meeting plugin or provideMeeting is required");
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

export { REACTION_EMOJI } from "@finch/core";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "@finch/core";

export type { ParticipantRole, AdmissionState, LobbyEntry, LobbyState } from "@finch/core";

export type {DeviceStorage,LocalInput,MediaProcessor,ProcessorContext,ProcessorError} from "@finch/core";

export type { RoomDataState, DataEntry, DataPolicy, DataValue, DataWrite, DataDelta } from "@finch/core";
