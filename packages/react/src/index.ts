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
import {
  MeetingSession,
  attachTrack,
  type AdaptiveDeliveryController,
  type AdaptiveDeliveryOptions,
  type MeetingSnapshot,
} from "@frappe/finch/legacy";
import { createDeviceStore } from "@frappe/finch/ui-helpers";

export {
  MeetingSession,
  AuthorizationError,
  Call,
  FinchError,
  attachTrack,
  DEFAULT_VISIBLE_CAMERA_LIMIT,
  REACTION_EMOJI,
} from "@frappe/finch/legacy";
export type * from "@frappe/finch/legacy";

const Context = createContext<MeetingSession | null>(null);

export function MeetingProvider({
  session: initial,
  leaveOnUnmount = true,
  children,
}: {
  session?: MeetingSession;
  leaveOnUnmount?: boolean;
  children?: ReactNode;
}) {
  const [session] = useState(() => initial ?? new MeetingSession());
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (leaveOnUnmount) queueMicrotask(() => { if (!mounted.current) void session.leave().catch(session.reportError); });
    };
  }, [session, leaveOnUnmount]);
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
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  return { session, snapshot };
}

export function useTrack<T extends HTMLMediaElement = HTMLVideoElement>(
  track: MediaStreamTrack | undefined,
  options?: { onBlocked?: (blocked: boolean) => void; onError?: (error: Error) => void },
) {
  const [node, setNode] = useState<T | null>(null);
  const cbs = useRef(options);
  useEffect(() => { cbs.current = options; });
  const ref = useMemo(() => {
    let cur: T | null = null;
    return {
      get current() { return cur; },
      set current(el: T | null) { if (cur !== el) { cur = el; setNode(el); } },
    };
  }, []);
  useEffect(() => {
    if (!track || !node) { cbs.current?.onBlocked?.(false); return; }
    const detach = attachTrack(
      node,
      track,
      (e) => cbs.current?.onError?.(e instanceof Error ? e : new Error(String(e))),
      (blocked) => cbs.current?.onBlocked?.(blocked),
    );
    return () => { detach(); cbs.current?.onBlocked?.(false); };
  }, [track, node]);
  return ref;
}

const selectActiveSpeakers = (s: MeetingSnapshot) => s.activeSpeakers;
const selectConnectionQuality = (s: MeetingSnapshot) => s.connectionQuality;
export const useActiveSpeakers = () => useMeetingSelector(selectActiveSpeakers);
export const useConnectionQuality = () => useMeetingSelector(selectConnectionQuality);

export function useDevices() {
  const session = useMeetingSession();
  const store = useMemo(() => createDeviceStore(() => session.devices()), [session]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => store.start(), [store]);
  return { devices: state.devices, loading: state.loading, error: state.error, refresh: store.refresh };
}

export function useAdaptiveDelivery(
  options?: boolean | AdaptiveDeliveryOptions,
): AdaptiveDeliveryController | null {
  const session = useMeetingSession();
  const enabled = options !== false;
  const opts = options && typeof options === "object" ? options : undefined;
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const [controller, setController] = useState<AdaptiveDeliveryController | null>(null);
  useEffect(() => {
    if (!enabled) { setController(null); return; }
    const next = session.createAdaptiveDelivery(optsRef.current);
    setController(next);
    return () => { next.dispose(); setController(null); };
  }, [session, enabled]);
  useEffect(() => {
    if (enabled) controller?.setOptions(optsRef.current);
  }, [enabled, controller, opts?.debounceMs, opts?.pauseWhenHidden, opts?.maxVisibleCameras]);
  return enabled ? controller : null;
}
