import { computed, defineComponent, h, inject, provide, ref, shallowRef, watch, type ComputedRef, type InjectionKey, type PropType } from "vue";
import {
  useAdaptiveDelivery,
  useDevices,
  useMeeting,
  useTrack,
  type AdaptiveDeliveryController,
  type AdaptiveDeliveryOptions,
  type Participant,
  type Source,
} from "./index.js";

export type { AdaptiveDeliveryOptions } from "./index.js";
const adaptiveKey: InjectionKey<ComputedRef<AdaptiveDeliveryController | null | undefined>> = Symbol("flock-adaptive");

const CameraSlot = defineComponent(
  (props: { producerId: string; track?: MediaStreamTrack; strings?: Partial<Strings> }) => {
    const adaptive = inject(adaptiveKey, null);
    const slot = shallowRef<Element | null>(null);
    watch(
      [slot, () => adaptive?.value ?? null, () => props.producerId],
      ([el, ctrl, id], _, onCleanup) => { if (el && ctrl) onCleanup(ctrl.observe(id, el)); },
      { flush: "sync" },
    );
    return () => h(
      "div",
      {
        ref: slot,
        class: "finch-camera-slot",
        "data-finch-camera-slot": "",
        "data-producer-id": props.producerId,
        "data-video-state": props.track ? "live" : "paused",
      },
      props.track ? [h(Track, { track: props.track, source: "camera", strings: props.strings })] : [],
    );
  },
  { props: ["producerId", "track", "strings"] },
);

export interface Strings {
  controls: string;
  mic: string;
  camera: string;
  screen: string;
  leave: string;
  devices: string;
  refresh: string;
  local: string;
  participants: string;
  dismiss?: string;
  enablePlayback?: string;
  notice: (code: string, message: string) => string;
}
const DEFAULT_NOTICES = new Map<string, string>([
  ["removed", "You were removed from the room."],
  ["banned", "You are banned from the room."],
  ["room_ended", "The room has ended."],
  ["authority_expired", "Your authorization has expired."],
  ["attachment_replaced", "Meeting moved to another device."],
]);
export const defaultStrings: Strings = {
  controls: "Meeting controls",
  mic: "Microphone",
  camera: "Camera",
  screen: "Screen share",
  leave: "Leave",
  devices: "Device chooser",
  refresh: "Refresh devices",
  local: "You",
  participants: "Participants",
  dismiss: "Dismiss",
  enablePlayback: "Enable playback",
  notice: (code, message) => DEFAULT_NOTICES.get(code) ?? message,
};
const stringProp = {
  // SAFETY: Vue runtime prop constructor carries PropType metadata only.
  type: Object as PropType<Partial<Strings>>,
  default: () => ({}),
};

export const Track = defineComponent({
  props: {
    // SAFETY: Vue runtime prop constructor carries PropType metadata only.
    track: Object as PropType<MediaStreamTrack>,
    local: Boolean,
    // SAFETY: Vue runtime prop constructor carries PropType metadata only.
    source: String as PropType<Source>,
    strings: stringProp,
  },
  setup(props) {
    const element = ref<HTMLMediaElement | null>(null);
    const { autoplayBlocked, retry } = useTrack(
      element,
      computed(() => props.track),
    );
    return () =>
      props.track
        ? h(
            "span",
            { "data-finch-track": "", "data-finch-source": props.source },
            [
              ((p) => (props.track?.kind === "audio" ? h("audio", p) : h("video", { ...p, playsinline: true })))({
                ref: element,
                autoplay: true,
                muted: props.local,
                "aria-label": props.track.kind === "audio" ? "Audio" : "Video",
              }),
              autoplayBlocked.value
                ? h(
                    "button",
                    { type: "button", onClick: () => void retry() },
                    { ...defaultStrings, ...props.strings }.enablePlayback ?? "Enable playback",
                  )
                : null,
            ],
          )
        : null;
  },
});

export const ParticipantTile = defineComponent({
  props: {
    // SAFETY: Vue runtime prop constructor carries PropType metadata only.
    participant: { type: Object as PropType<Participant>, required: true },
    strings: stringProp,
  },
  setup(props) {
    const { snapshot } = useMeeting();
    const adaptive = inject(adaptiveKey, null);
    return () => {
      const state = snapshot.value;
      const label = props.participant.name || props.participant.subject;
      const speaking = state.activeSpeakers.some((sp) => sp.connection === props.participant.connection);
      const tracks = state.remoteTracks.filter((t) => t.connection === props.participant.connection);
      const pubById = new Map(state.publications.map((p) => [p.id, p]));
      const cameras = adaptive?.value !== undefined
        ? state.publications.filter((p) => p.connection === props.participant.connection && p.kind === "video" && p.source !== "screen")
        : [];
      const cameraIds = new Set(cameras.map((p) => p.id));
      const trackById = new Map(tracks.map((t) => [t.id, t.track]));
      return h(
        "article",
        {
          class: "finch-tile",
          "data-finch-tile": "",
          "data-finch-speaking": speaking ? "" : undefined,
          "aria-label": label,
        },
        [
          h("p", label),
          ...cameras.map((p) => h(CameraSlot, { key: p.id, producerId: p.id, track: trackById.get(p.id), strings: props.strings })),
          ...tracks.flatMap((t) => (cameraIds.has(t.id) ? [] : [h(Track, { key: t.id, track: t.track, source: pubById.get(t.id)?.source, strings: props.strings })])),
        ],
      );
    };
  },
});

export const Notice = defineComponent({
  props: { strings: stringProp },
  setup(props) {
    const { session, snapshot } = useMeeting();
    return () => {
      const error = snapshot.value.error;
      const code = error?.code ?? "unknown_error";
      const s = { ...defaultStrings, ...props.strings };
      return error
        ? h("div", { "data-finch-notice": "", "data-code": code }, [
            h("p", { role: "alert", "data-code": code }, s.notice(code, error.message)),
            h("button", { type: "button", "data-finch-dismiss": "", onClick: () => session.clearError() }, s.dismiss ?? "Dismiss"),
          ])
        : null;
    };
  },
});

export const Toolbar = defineComponent({
  props: { strings: stringProp },
  setup(props) {
    const { session, snapshot } = useMeeting();
    const busyKeys = ref<Set<string>>(new Set());
    const run = async (key: string, fn: () => Promise<unknown>) => {
      busyKeys.value = new Set(busyKeys.value).add(key);
      try {
        await fn();
      } catch (e) {
        session.reportError(e);
      } finally {
        const next = new Set(busyKeys.value);
        next.delete(key);
        busyKeys.value = next;
      }
    };
    return () => {
      const s = { ...defaultStrings, ...props.strings };
      const leaving = busyKeys.value.has("leave");
      return h("div", { role: "toolbar", "aria-label": s.controls }, [
        ...(["mic", "camera", "screen"] as const).map((source) =>
          h(
            "button",
            {
              type: "button",
              disabled: leaving || busyKeys.value.has(source) || snapshot.value.state !== "joined",
              "aria-pressed": !!snapshot.value.localTracks[source],
              onClick: () =>
                run(source, () =>
                  session.setSource(
                    source,
                    !snapshot.value.localTracks[source],
                  ),
                ),
            },
            s[source],
          ),
        ),
        h(
          "button",
          {
            type: "button",
            disabled:
              leaving || (["idle", "closed"].includes(snapshot.value.state) && snapshot.value.recovery !== "recovering"),
            onClick: () => run("leave", session.leave),
          },
          s.leave,
        ),
      ]);
    };
  },
});

export const DeviceChooser = defineComponent({
  props: { strings: stringProp },
  setup(props) {
    const { session, snapshot } = useMeeting();
    const { devices, refresh } = useDevices();
    const busy = ref(false);
    const run = async (fn: () => Promise<unknown>) => {
      busy.value = true;
      try {
        await fn();
      } catch (e) {
        session.reportError(e);
      } finally {
        busy.value = false;
      }
    };
    return () => {
      const s = { ...defaultStrings, ...props.strings };
      return h(
        "fieldset",
        { disabled: busy.value, "data-finch-devices": "" },
        [
          h("legend", s.devices),
          h(
            "button",
            {
              type: "button",
              onClick: () => void run(refresh),
            },
            s.refresh,
          ),
          session.speakerSupported
            ? h("label", [
                "Speaker",
                h(
                  "select",
                  {
                    "aria-label": "Speaker device",
                    onChange: (e: Event) => {
                      const target = e.target;
                      if (target instanceof HTMLSelectElement) void run(() => session.selectSpeaker(target.value));
                    },
                  },
                  [
                    h("option", { value: "" }, "Default"),
                    ...devices.value.filter((d) => d.kind === "audiooutput").map((d) => h("option", { key: d.deviceId, value: d.deviceId }, d.label || "Speaker")),
                  ],
                ),
              ])
            : null,
          ...(["mic", "camera"] as const).map((source) =>
            h("label", [
              s[source],
              h(
                "select",
                {
                  "aria-label": s[source] + " device",
                  value: snapshot.value.localTracks[source]?.getSettings().deviceId ?? "",
                  onChange: (e: Event) => {
                    const target = e.target;
                    if (target instanceof HTMLSelectElement) {
                      void run(() => session.selectDevice(source, target.value));
                    }
                  },
                },
                [
                  h("option", { value: "", disabled: true }, s.devices),
                  ...devices.value
                    .filter(
                      (d) =>
                        d.kind ===
                        (source === "mic" ? "audioinput" : "videoinput"),
                    )
                    .map((d, i) =>
                      h(
                        "option",
                        { value: d.deviceId },
                        d.label || s[source] + " " + (i + 1),
                      ),
                    ),
                ],
              ),
            ]),
          ),
        ],
      );
    };
  },
});

export const Meeting = defineComponent(
  (props: { strings?: Partial<Strings>; adaptiveDelivery?: boolean | AdaptiveDeliveryOptions }, { slots }) => {
    const { snapshot } = useMeeting();
    const enabled = computed(() => props.adaptiveDelivery !== false);
    const controller = useAdaptiveDelivery(() => props.adaptiveDelivery);
    provide(adaptiveKey, computed(() => (enabled.value ? controller.value : undefined)));
    return () => {
      const s = { ...defaultStrings, ...props.strings };
      const state = snapshot.value;
      const remoteParticipants = state.participants.filter((p) => !p.local);
      const tiles = h(
        "div",
        { class: "finch-grid", "data-finch-grid": "", "aria-label": s.participants },
        [
          h("article", { class: "finch-tile", "data-finch-tile": "", "data-finch-local": "" }, [
            h("p", s.local),
            ...(["camera", "screen"] as const).flatMap((source) => {
              const track = state.localTracks[source];
              return track ? [h(Track, { key: source, track, local: true, source, strings: props.strings })] : [];
            }),
          ]),
          ...remoteParticipants.map((p) =>
            h(ParticipantTile, {
              key: p.connection,
              participant: p,
              strings: props.strings,
            }),
          ),
        ],
      );
      return h("section", { class: "finch-meeting", "data-finch-meeting": "", "data-finch-quality": state.connectionQuality.quality }, [
        h("output", { "aria-label": "Connection state" }, state.state),
        state.recovery === "recovering" ? h("p", { role: "status" }, "Reconnecting…") : null,
        h(Notice, { strings: props.strings }),
        slots.layout ? slots.layout({ tiles }) : tiles,
        h(Toolbar, { strings: props.strings }),
        h(DeviceChooser, { strings: props.strings }),
        h(DailyPanel),
      ]);
    };
  },
  { props: ["strings", "adaptiveDelivery"] },
);

export { REACTION_EMOJI } from "./index.js";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "./index.js";
export const DailyPanel = defineComponent({
  setup() {
    const { session, snapshot } = useMeeting(), text = ref(""), open = ref(false), question = ref(""), options = ref("");
    const host = () => ["host", "cohost"].includes(snapshot.value.admission?.role ?? "");
    const run = (work: Promise<unknown>) => void work.catch(session.reportError);
    return () =>
      h("aside", { "aria-label": "In-call activity", "data-finch-daily": "" }, [
        snapshot.value.daily.pinned ? h("section", { "aria-label": "Pinned message" }, [snapshot.value.daily.pinned.text, host() ? h("button", { onClick: () => run(session.pinChat(null)) }, "Unpin") : null]) : null,
        ...(snapshot.value.daily.polls ?? []).map((p) => h("section", { key: p.id, "aria-label": "Poll" }, [h("p", null, p.question), ...p.options.map((option, i) => h("button", { key: i, disabled: p.closed, onClick: () => run(session.votePoll(p.id, i)) }, `${option}: ${p.tallies[i]}`)), host() && !p.closed ? h("button", { onClick: () => run(session.closePoll(p.id)) }, "Close poll") : null])),
        host() ? h("form", { onSubmit: (e: Event) => { e.preventDefault(); run(session.createPoll(question.value, options.value.split("\n")).then(() => { question.value = ""; options.value = ""; })); } }, [h("input", { "aria-label": "Poll question", value: question.value, onInput: (e: Event) => { if (e.target instanceof HTMLInputElement) question.value = e.target.value; } }), h("textarea", { "aria-label": "Poll options, one per line", value: options.value, onInput: (e: Event) => { if (e.target instanceof HTMLTextAreaElement) options.value = e.target.value; } }), h("button", { type: "submit" }, "Create poll")]) : null,
        h("button", { onClick: () => { open.value = !open.value; session.setChatOpen(open.value); } }, `Chat (${snapshot.value.unreadChat})`),
        open.value
          ? h("section", { "aria-label": "Chat" }, [
              ...snapshot.value.daily.messages.map((m) => h("p", { key: m.id }, [`${m.subject}: ${m.text}`, host() ? h("button", { onClick: () => run(session.pinChat(m.id)) }, "Pin message") : null])),
              h("form", { onSubmit: (e: Event) => { e.preventDefault(); run(session.sendChat(text.value).then(() => (text.value = ""))); } }, [h("input", { "aria-label": "Message", value: text.value, maxLength: 4096, onInput: (e: Event) => { if (e.target instanceof HTMLInputElement) text.value = e.target.value; } }), h("button", { type: "submit" }, "Send")]),
            ])
          : null,
        h("button", { onClick: () => run(session.setHand(!snapshot.value.daily.hands.some((x) => snapshot.value.participants.some((p) => p.local && p.connection === x.connection)))) }, "Raise or lower hand"),
        h("ol", { "aria-label": "Raised hands" }, snapshot.value.daily.hands.map((hand) => h("li", { key: hand.connection }, [hand.subject, host() || snapshot.value.participants.some((p) => p.local && p.connection === hand.connection) ? h("button", { onClick: () => run(session.setHand(false, hand.connection)) }, "Lower hand") : null]))),
        ...(["👍", "👏", "❤️", "😂", "🎉"] as const).map((emoji) => h("button", { key: emoji, "aria-label": `React ${emoji}`, onClick: () => run(session.react(emoji)) }, emoji)),
        h("output", { "aria-label": "Reactions" }, snapshot.value.daily.reactions.map((r) => `${r.subject} ${r.emoji}`).join(" ")),
      ]);
  },
});

export const Preview = defineComponent({
  setup() {
    const { snapshot } = useMeeting();
    return () => h(Track, { track: snapshot.value.localTracks.camera, local: true, source: "camera" });
  },
});
