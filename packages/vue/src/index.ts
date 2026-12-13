import {
  computed,
  inject,
  provide,
  readonly,
  ref,
  shallowRef,
  toValue,
  onMounted,
  onUnmounted,
  onScopeDispose,
  watch,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
  type Plugin,
  type Ref,
} from "vue";
import {
  MeetingSession,
  attachTrack,
  type AdaptiveDeliveryController,
  type AdaptiveDeliveryOptions,
  type MeetingSnapshot,
} from "@frappe/finch";
export {
  MeetingSession,
  AuthorizationError,
  Call,
  FinchError,
  attachTrack,
  DEFAULT_VISIBLE_CAMERA_LIMIT,
  REACTION_EMOJI,
} from "@frappe/finch";
export type {
  ActiveSpeaker,
  AdaptiveDeliveryController,
  AdaptiveDeliveryOptions,
  AdmissionState,
  CallOptions,
  Caption,
  CaptionEvent,
  CaptionStatus,
  CaptionsState,
  CaptureOutputs,
  ChatMessage,
  ConnectionQuality,
  ConnectionQualitySnapshot,
  DailyState,
  DataDelta,
  DataEntry,
  DataPolicy,
  DataValue,
  DataWrite,
  DeviceStorage,
  JoinGrant,
  LayerDemand,
  LobbyEntry,
  LobbyState,
  LocalInput,
  MediaHealthState,
  MediaProcessor,
  MeetingSnapshot,
  Participant,
  ParticipantRole,
  Poll,
  ProcessorContext,
  ProcessorError,
  RaisedHand,
  Reaction,
  ReactionEmoji,
  RemotePublication,
  RemoteTrack,
  RoomDataState,
  SessionCall,
  SessionIdentity,
  SessionMediaHealthRow,
  SharedStageState,
  Source,
  State,
  TranscriptionState,
  VideoCodecPreference,
} from "@frappe/finch";

const key: InjectionKey<MeetingSession> = Symbol("flock");

export function createMeetingPlugin(
  session = new MeetingSession(),
  options: { leaveOnUnmount?: boolean } = {},
): Plugin {
  return {
    install(app) {
      app.provide(key, session);
      if (options.leaveOnUnmount ?? true) {
        app.onUnmount(() => {
          void session.leave().catch(session.reportError);
        });
      }
    },
  };
}

export function provideMeeting(
  session = new MeetingSession(),
  options: { leaveOnUnmount?: boolean } = {},
) {
  provide(key, session);
  if (options.leaveOnUnmount ?? true) {
    onUnmounted(() => {
      void session.leave().catch(session.reportError);
    });
  }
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
  const { snapshot } = useMeeting();
  let has = false;
  let current: T;
  return computed<T>(() => {
    const next = selector(snapshot.value);
    if (has && equals(current, next)) return current;
    has = true;
    return (current = next);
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

export const useActiveSpeakers = () => useMeetingSelector((s) => s.activeSpeakers);
export const useConnectionQuality = () => useMeetingSelector((s) => s.connectionQuality);

export function useTrack(
  element: Ref<HTMLMediaElement | null>,
  track: Ref<MediaStreamTrack | undefined>,
  options?: { onBlocked?: (blocked: boolean) => void; onError?: (error: Error) => void },
) {
  const autoplayBlocked = ref(false);
  let detach: ReturnType<typeof attachTrack> | undefined;
  const stop = watch(
    [element, track],
    () => {
      detach?.();
      detach = undefined;
      autoplayBlocked.value = false;
      options?.onBlocked?.(false);
      if (element.value && track.value) {
        detach = attachTrack(
          element.value,
          track.value,
          (e) => options?.onError?.(e instanceof Error ? e : new Error(String(e))),
          (blocked) => {
            autoplayBlocked.value = blocked;
            options?.onBlocked?.(blocked);
          },
        );
      }
    },
    { immediate: true, flush: "post" },
  );
  onScopeDispose(() => {
    stop();
    detach?.();
    detach = undefined;
    autoplayBlocked.value = false;
    options?.onBlocked?.(false);
  });
  const retry = async () => {
    const el = element.value;
    if (!el) return;
    try {
      await el.play();
      autoplayBlocked.value = false;
      options?.onBlocked?.(false);
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause));
      if (err.name === "NotAllowedError") {
        autoplayBlocked.value = true;
        options?.onBlocked?.(true);
      }
      options?.onError?.(err);
    }
  };
  return { autoplayBlocked: readonly(autoplayBlocked), retry };
}

export function useDevices() {
  const session = useMeetingSession();
  const devices = shallowRef<MediaDeviceInfo[]>([]);
  const loading = ref(false);
  const error = shallowRef<Error | undefined>(undefined);
  let disposed = false;
  let seq = 0;
  let stopListening: (() => void) | undefined;
  const refresh = async () => {
    const id = ++seq;
    loading.value = true;
    try {
      const list = await session.devices();
      if (!disposed && id === seq) { devices.value = list; error.value = undefined; }
      return list;
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause));
      if (!disposed && id === seq) error.value = err;
      throw err;
    } finally {
      if (!disposed && id === seq) loading.value = false;
    }
  };
  onMounted(() => {
    void refresh().catch(() => {});
    const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onChange = () => { void refresh().catch(() => {}); };
    media?.addEventListener?.("devicechange", onChange);
    stopListening = () => media?.removeEventListener?.("devicechange", onChange);
  });
  onScopeDispose(() => { disposed = true; stopListening?.(); stopListening = undefined; });
  return { devices: readonly(devices), loading: readonly(loading), error: readonly(error), refresh };
}

const adaptiveOptions = (v?: boolean | AdaptiveDeliveryOptions) =>
  typeof v === "object" && v !== null ? v : undefined;

export function useAdaptiveDelivery(
  options?: MaybeRefOrGetter<boolean | AdaptiveDeliveryOptions | undefined>,
): ComputedRef<AdaptiveDeliveryController | null> {
  const session = useMeetingSession();
  const enabled = computed(() => toValue(options) !== false);
  const controller = shallowRef<AdaptiveDeliveryController | null>(null);
  const mounted = shallowRef(false);
  const option = () => adaptiveOptions(toValue(options));
  onMounted(() => { mounted.value = true; });
  watch(
    [mounted, enabled],
    ([isMounted, on], _, onCleanup) => {
      if (!isMounted || !on) { controller.value = null; return; }
      const next = session.createAdaptiveDelivery(option());
      controller.value = next;
      onCleanup(() => { next.dispose(); if (controller.value === next) controller.value = null; });
    },
    { flush: "sync" },
  );
  watch(
    [() => option()?.debounceMs, () => option()?.pauseWhenHidden, () => option()?.maxVisibleCameras],
    () => { if (enabled.value) controller.value?.setOptions(option()); },
    { flush: "sync" },
  );
  return computed(() => (enabled.value ? controller.value : null));
}
