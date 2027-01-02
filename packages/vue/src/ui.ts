import { computed, defineComponent, h, inject, provide, ref, shallowRef, watch, type InjectionKey, type Ref, type SlotsType } from "vue";
import { defaultStrings, initials, localFirst, noticesOf, resolveStrings, sameNotices, type Strings } from "@frappe/finch/ui-helpers";
import {
  REACTION_EMOJI,
  useCall,
  useCallSelector,
  useCallStatus,
  useCamera,
  useCaptions,
  useChat,
  useDevices,
  useHands,
  useLobby,
  useMic,
  useParticipants,
  usePolls,
  useReactions,
  useScreen,
  useSpeaker,
  Video,
  type Device,
  type Participant,
  type VideoSource,
} from "./index.js";

export { defaultStrings, type Strings };

const stringsKey: InjectionKey<Readonly<Ref<Strings>>> = Symbol("finch-strings");
const useStrings = () => inject(stringsKey, () => shallowRef(defaultStrings), true);
const useCan = () => useCallSelector((snapshot) => snapshot.can);
const useInCall = () => useCallSelector((snapshot) => snapshot.status === "joined");
const flag = (on: boolean) => (on ? "" : undefined);

function useAllowed(action: "mic" | "camera" | "screen") {
  const can = useCan(), joined = useInCall();
  return computed(() => can.value[action] || !joined.value);
}

function useSubmit(work: () => Promise<unknown>) {
  const pending = ref(false);
  const submit = (event: Event) => {
    event.preventDefault();
    if (pending.value) return;
    pending.value = true;
    void work().catch(() => {}).finally(() => { pending.value = false; });
  };
  return { pending, submit };
}

const button = (label: string, action: () => unknown, props: { on?: boolean; busy?: boolean; disabled?: boolean } = {}) =>
  h("button", {
    type: "button",
    disabled: props.disabled,
    "aria-busy": props.busy || undefined,
    "data-finch-on": flag(props.on ?? false),
    onClick: () => void action(),
  }, label);

const valueOf = ({ target }: Event): string =>
  target && "value" in target && typeof target.value === "string" ? target.value : "";

export const MicButton = defineComponent(() => {
  const mic = useMic(), strings = useStrings(), allowed = useAllowed("mic");
  return () => allowed.value
    ? button(mic.muted ? strings.value.unmute : strings.value.mute, mic.toggleMute, { on: !mic.muted, busy: mic.pending })
    : null;
}, { name: "MicButton" });

export const CameraButton = defineComponent(() => {
  const camera = useCamera(), strings = useStrings(), allowed = useAllowed("camera");
  return () => allowed.value
    ? button(camera.enabled ? strings.value.cameraOff : strings.value.cameraOn, camera.toggle, { on: camera.enabled, busy: camera.pending })
    : null;
}, { name: "CameraButton" });

export const ScreenButton = defineComponent(() => {
  const screen = useScreen(), strings = useStrings(), allowed = useAllowed("screen"), joined = useInCall();
  return () => allowed.value
    ? button(screen.enabled ? strings.value.stopSharing : strings.value.shareScreen, () => (screen.enabled ? screen.stop() : screen.start()),
        { on: screen.enabled, busy: screen.pending, disabled: screen.pending || !joined.value })
    : null;
}, { name: "ScreenButton" });

export const CaptionsButton = defineComponent(() => {
  const captions = useCaptions(), strings = useStrings(), can = useCan();
  return () => can.value.captions
    ? button(captions.enabled ? strings.value.captionsOff : strings.value.captionsOn,
        () => (captions.enabled ? captions.disable() : captions.enable()), { on: captions.enabled })
    : null;
}, { name: "CaptionsButton" });

export const LeaveButton = defineComponent(() => {
  const { leave } = useCall(), strings = useStrings(), status = useCallStatus();
  return () => button(strings.value.leave, leave, { disabled: status.value === "idle" || status.value === "ended" });
}, { name: "LeaveButton" });

export const Toolbar = defineComponent((_props, { slots }) => {
  const strings = useStrings();
  return () => h("div", { role: "toolbar", "aria-label": strings.value.controls, "data-finch-toolbar": "" },
    slots.default?.() ?? [h(MicButton), h(CameraButton), h(ScreenButton), h(CaptionsButton), h(LeaveButton)]);
}, { name: "Toolbar" });

export const ParticipantTile = defineComponent((props: { participant: Participant; source?: VideoSource }, { slots }) => {
  const strings = useStrings();
  return () => {
    const { participant, source = "camera" } = props, { enabled, track } = participant[source];
    const name = participant.isLocal ? strings.value.you : participant.name;
    const label = source === "screen" ? strings.value.screenOf(name) : name;
    return h("article", {
      "aria-label": label,
      "data-finch-tile": source,
      "data-finch-local": flag(participant.isLocal),
      "data-finch-speaking": flag(source === "camera" && participant.isSpeaking),
    }, [
      h("div", { "data-finch-video": "" }, [
        enabled ? h(Video, { participant, source }) : null,
        track ? null : h("span", { "aria-hidden": "true", "data-finch-avatar": "" }, initials(participant.name)),
      ]),
      h("p", [
        label,
        source === "camera" && participant.mic.muted ? h("small", strings.value.muted) : null,
        source === "camera" && participant.handRaised ? h("span", { role: "img", "aria-label": strings.value.handRaised }, "✋") : null,
        slots.default?.(),
      ]),
    ]);
  };
}, { name: "ParticipantTile", props: ["participant", "source"] });

export const ParticipantGrid = defineComponent({
  name: "ParticipantGrid",
  // SAFETY: Vue reads SlotsType only as a type, and the runtime value stays an empty object.
  slots: Object as SlotsType<{ default?: { participant: Participant } }>,
  setup(_props, { slots }) {
    const people = useParticipants(), participants = computed(() => localFirst(people.value));
    return () => h("div", { "data-finch-grid": "" }, slots.default
      ? participants.value.map((participant) => slots.default?.({ participant }))
      : [
          ...participants.value.filter(({ screen }) => screen.enabled).map((participant) =>
            h(ParticipantTile, { key: `${participant.id}:screen`, participant, source: "screen" })),
          ...participants.value.map((participant) => h(ParticipantTile, { key: participant.id, participant })),
        ]);
  },
});

export const CallNotice = defineComponent(() => {
  const call = useCall(), strings = useStrings();
  const notices = useCallSelector((snapshot) => noticesOf(snapshot, strings.value), sameNotices);
  return () => notices.value.length
    ? h("div", { "data-finch-notices": "" }, notices.value.map(({ role, code, text, action }) =>
        h("div", { key: code, "data-finch-notice": code }, [
          text ? h("p", { role }, text) : null,
          action === "dismiss" ? button(strings.value.dismiss, call.clearError) : null,
          action === "resumeAudio" ? button(strings.value.resumeAudio, call.speaker.resume) : null,
        ])))
    : null;
}, { name: "CallNotice" });

export const CaptionsOverlay = defineComponent(() => {
  const captions = useCaptions(), strings = useStrings();
  return () => captions.enabled
    ? h("div", { role: "log", "aria-label": strings.value.captions, "data-finch-captions": "" },
        captions.lines.map(({ id, name, text }) => h("p", { key: id }, [h("b", name), " ", text])))
    : null;
}, { name: "CaptionsOverlay" });

export const DeviceSettings = defineComponent(() => {
  const devices = useDevices(), mic = useMic(), camera = useCamera(), speaker = useSpeaker(), strings = useStrings();
  const choose = (label: string, list: readonly Device[], value: string | undefined, onSelect: (deviceId: string) => Promise<void>) =>
    h("label", [
      label,
      h("select", { value: list.some(({ id }) => id === value) ? value : "", onChange: (event: Event) => void onSelect(valueOf(event)) }, [
        h("option", { value: "" }, strings.value.defaultDevice),
        ...list.map(({ id, label: name }) => h("option", { key: id, value: id }, name)),
      ]),
    ]);
  return () => h("section", { "aria-label": strings.value.devices, "data-finch-panel": "devices" }, [
    choose(strings.value.microphone, devices.mics, mic.deviceId, mic.setDevice),
    choose(strings.value.camera, devices.cameras, camera.deviceId, camera.setDevice),
    speaker.canSelect ? choose(strings.value.speaker, devices.speakers, speaker.deviceId, speaker.setDevice) : null,
  ]);
}, { name: "DeviceSettings" });

export const ChatPanel = defineComponent(() => {
  const chat = useChat(), strings = useStrings(), can = useCan(), text = ref("");
  const { pending, submit } = useSubmit(async () => {
    const draft = text.value;
    if (!draft.trim()) return;
    await chat.send(draft);
    if (text.value === draft) text.value = "";
  });
  watch(() => chat.unreadCount, (unread) => { if (unread) chat.markRead(); }, { immediate: true });
  return () => h("section", { "aria-label": strings.value.chat, "data-finch-panel": "chat" }, [
    chat.pinned
      ? h("p", { role: "note", "aria-label": strings.value.pinnedMessage }, [
          h("b", chat.pinned.name), " ", chat.pinned.text, can.value.moderate ? button(strings.value.unpin, chat.unpin) : null,
        ])
      : null,
    h("ol", { role: "log", "aria-label": strings.value.chat }, chat.messages.map((message) => h("li", { key: message.id }, [
      h("b", message.name), " ", message.text, can.value.moderate ? button(strings.value.pin, () => chat.pin(message.id)) : null,
    ]))),
    h("form", { onSubmit: submit }, [
      h("input", {
        "aria-label": strings.value.message,
        value: text.value,
        maxlength: 4096,
        onInput: (event: Event) => { text.value = valueOf(event); },
      }),
      h("button", { type: "submit", disabled: pending.value || !text.value.trim() }, strings.value.send),
    ]),
  ]);
}, { name: "ChatPanel" });

export const PeoplePanel = defineComponent(() => {
  const participants = useParticipants(), hands = useHands(), lobby = useLobby(), strings = useStrings(), can = useCan();
  const raised = computed(() => participants.value.some(({ isLocal, handRaised }) => isLocal && handRaised));
  return () => h("section", { "aria-label": strings.value.people, "data-finch-panel": "people" }, [
    lobby.waiting.length
      ? h("div", { role: "group", "aria-label": strings.value.waiting }, [
          h("p", [strings.value.waiting, button(strings.value.admitAll, lobby.admitAll)]),
          h("ul", lobby.waiting.map((entry) => h("li", { key: entry.id }, [
            entry.name,
            button(strings.value.admit, () => lobby.admit(entry)),
            button(strings.value.deny, () => lobby.deny(entry)),
          ]))),
        ])
      : null,
    h("ul", participants.value.map(({ id, name, isLocal, mic, handRaised }) => h("li", { key: id }, [
      isLocal ? strings.value.you : name,
      mic.muted ? h("small", strings.value.muted) : null,
      handRaised ? h("span", { role: "img", "aria-label": strings.value.handRaised }, "✋") : null,
      handRaised && !isLocal && can.value.lowerHands ? button(strings.value.lowerHand, () => hands.lower(id)) : null,
    ]))),
    button(raised.value ? strings.value.lowerHand : strings.value.raiseHand, () => (raised.value ? hands.lower() : hands.raise()), { on: raised.value }),
  ]);
}, { name: "PeoplePanel" });

export const ReactionBar = defineComponent(() => {
  const reactions = useReactions(), strings = useStrings();
  return () => h("div", { role: "group", "aria-label": strings.value.reactions, "data-finch-reactions": "" }, [
    ...REACTION_EMOJI.map((emoji) => button(emoji, () => reactions.send(emoji))),
    h("output", reactions.recent.map(({ name, emoji }) => `${name} ${emoji}`).join(" ")),
  ]);
}, { name: "ReactionBar" });

export const PollsPanel = defineComponent(() => {
  const polls = usePolls(), strings = useStrings(), can = useCan(), question = ref(""), options = ref("");
  const { pending, submit } = useSubmit(async () => {
    const draft = { question: question.value, options: options.value };
    await polls.create({ question: draft.question, options: draft.options.split("\n").filter((option) => option.trim()) });
    if (question.value === draft.question) question.value = "";
    if (options.value === draft.options) options.value = "";
  });
  return () => h("section", { "aria-label": strings.value.polls, "data-finch-panel": "polls" }, [
    ...polls.polls.map((poll) => h("div", { key: poll.id, role: "group", "aria-label": poll.question }, [
      h("p", poll.question),
      ...poll.options.map(({ text, votes }, index) => button(`${text}: ${votes}`, () => polls.vote(poll.id, index), { disabled: poll.closed })),
      can.value.moderate && !poll.closed ? button(strings.value.closePoll, () => polls.close(poll.id)) : null,
    ])),
    can.value.moderate
      ? h("form", { onSubmit: submit }, [
          h("input", {
            "aria-label": strings.value.question,
            value: question.value,
            onInput: (event: Event) => { question.value = valueOf(event); },
          }),
          h("textarea", {
            "aria-label": strings.value.pollOptions,
            value: options.value,
            onInput: (event: Event) => { options.value = valueOf(event); },
          }),
          h("button", { type: "submit", disabled: pending.value || !question.value.trim() }, strings.value.createPoll),
        ])
      : null,
  ]);
}, { name: "PollsPanel" });

const PANELS = { people: PeoplePanel, chat: ChatPanel, polls: PollsPanel, devices: DeviceSettings };
const PANEL_NAMES = ["people", "chat", "polls", "devices"] as const;

const Panels = defineComponent(() => {
  const strings = useStrings(), open = ref<keyof typeof PANELS>();
  const count = useCallSelector((snapshot) => snapshot.participantCount), unread = useCallSelector((snapshot) => snapshot.chat.unreadCount);
  return () => {
    const { people, chat, polls, devices } = strings.value;
    const labels = { people: `${people} (${count.value})`, chat: unread.value ? `${chat} (${unread.value})` : chat, polls, devices };
    return h("aside", { "data-finch-panels": "" }, [
      ...PANEL_NAMES.map((name) => h("button", {
        type: "button",
        "aria-expanded": open.value === name,
        onClick: () => { open.value = open.value === name ? undefined : name; },
      }, labels[name])),
      open.value ? h(PANELS[open.value]) : null,
    ]);
  };
}, { name: "Panels" });

const Preview = defineComponent(() => {
  const status = useCallStatus(), camera = useCamera();
  return () => camera.enabled && status.value !== "joined" && status.value !== "reconnecting"
    ? h("div", { "data-finch-tile": "camera", "data-finch-local": "", "data-finch-preview": "" }, [h("div", { "data-finch-video": "" }, [h(Video)])])
    : null;
}, { name: "Preview" });

export const Meeting = defineComponent((props: { strings?: Partial<Strings> }, { slots }) => {
  const status = useCallStatus();
  provide(stringsKey, computed(() => resolveStrings(props.strings)));
  return () => h("section", { "data-finch-meeting": status.value },
    slots.default?.() ?? [h(CallNotice), h(Preview), h(ParticipantGrid), h(CaptionsOverlay), h(Toolbar), h(ReactionBar), h(Panels)]);
}, { name: "Meeting", props: ["strings"] });
