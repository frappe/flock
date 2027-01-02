import {
  createContext,
  createElement as h,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from "react";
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
  type CallSnapshot,
  type Device,
  type Participant,
  type VideoSource,
} from "./index.js";

export { defaultStrings, type Strings };

interface Styled {
  className?: string;
}

const StringsContext = createContext<Strings>(defaultStrings);
const useStrings = () => useContext(StringsContext);
const flag = (on: boolean) => (on ? "" : undefined);
const selectCan = (snapshot: CallSnapshot) => snapshot.can;
const inCall = (snapshot: CallSnapshot) => snapshot.status === "joined";
const canLeave = ({ status }: CallSnapshot) => status !== "idle" && status !== "ended";

function useAllowed(action: "mic" | "camera" | "screen" | "captions"): boolean {
  const can = useCallSelector(selectCan), joined = useCallSelector(inCall);
  return can[action] || !joined;
}

function useSubmit(work: () => Promise<unknown>) {
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    void work().catch(() => {}).finally(() => {
      busy.current = false;
      setPending(false);
    });
  };
  return { pending, submit };
}

const button = (label: string, action: () => unknown, props: { on?: boolean; busy?: boolean; disabled?: boolean } & Styled = {}) =>
  h("button", {
    type: "button",
    className: props.className,
    disabled: props.disabled,
    "aria-busy": props.busy || undefined,
    "data-finch-on": flag(props.on ?? false),
    onClick: () => void action(),
  }, label);

export function MicButton({ className }: Styled): ReactElement | null {
  const mic = useMic(), strings = useStrings();
  if (!useAllowed("mic")) return null;
  return button(mic.muted ? strings.unmute : strings.mute, mic.toggleMute, { className, on: !mic.muted, busy: mic.pending });
}

export function CameraButton({ className }: Styled): ReactElement | null {
  const camera = useCamera(), strings = useStrings();
  if (!useAllowed("camera")) return null;
  return button(camera.enabled ? strings.cameraOff : strings.cameraOn, camera.toggle, { className, on: camera.enabled, busy: camera.pending });
}

export function ScreenButton({ className }: Styled): ReactElement | null {
  const { enabled, pending, start, stop } = useScreen(), strings = useStrings(), joined = useCallSelector(inCall);
  if (!useAllowed("screen")) return null;
  return button(enabled ? strings.stopSharing : strings.shareScreen, () => (enabled ? stop() : start()),
    { className, on: enabled, busy: pending, disabled: pending || !joined });
}

export function CaptionsButton({ className }: Styled): ReactElement | null {
  const { enabled, enable, disable } = useCaptions(), strings = useStrings();
  if (!useCallSelector(selectCan).captions) return null;
  return button(enabled ? strings.captionsOff : strings.captionsOn, () => (enabled ? disable() : enable()), { className, on: enabled });
}

export function LeaveButton({ className }: Styled): ReactElement {
  const { leave } = useCall();
  return button(useStrings().leave, leave, { className, disabled: !useCallSelector(canLeave) });
}

export function Toolbar({ className, children }: Styled & { children?: ReactNode }): ReactElement {
  return h("div", { className, role: "toolbar", "aria-label": useStrings().controls, "data-finch-toolbar": "" },
    children ?? h(Fragment, null, h(MicButton), h(CameraButton), h(ScreenButton), h(CaptionsButton), h(LeaveButton)));
}

export function ParticipantTile({
  participant,
  source = "camera",
  className,
  children,
}: Styled & { participant: Participant; source?: VideoSource; children?: ReactNode }): ReactElement {
  const strings = useStrings(), { enabled, track } = participant[source];
  const name = participant.isLocal ? strings.you : participant.name;
  const label = source === "screen" ? strings.screenOf(name) : name;
  return h("article", {
    className,
    "aria-label": label,
    "data-finch-tile": source,
    "data-finch-local": flag(participant.isLocal),
    "data-finch-speaking": flag(source === "camera" && participant.isSpeaking),
  },
    h("div", { "data-finch-video": "" },
      enabled ? h(Video, { participant, source }) : null,
      track ? null : h("span", { "aria-hidden": true, "data-finch-avatar": "" }, initials(participant.name))),
    h("p", null,
      label,
      source === "camera" && participant.mic.muted ? h("small", null, strings.muted) : null,
      source === "camera" && participant.handRaised ? h("span", { role: "img", "aria-label": strings.handRaised }, "✋") : null,
      children));
}

export function ParticipantGrid({ className, children }: Styled & { children?: (participant: Participant) => ReactNode }): ReactElement {
  const participants = localFirst(useParticipants());
  const tiles = children
    ? participants.map((participant) => h(Fragment, { key: participant.id }, children(participant)))
    : [
        ...participants.filter(({ screen }) => screen.enabled).map((participant) =>
          h(ParticipantTile, { key: `${participant.id}:screen`, participant, source: "screen" })),
        ...participants.map((participant) => h(ParticipantTile, { key: participant.id, participant })),
      ];
  return h("div", { className, "data-finch-grid": "" }, tiles);
}

export function CallNotice({ className }: Styled): ReactElement | null {
  const call = useCall(), strings = useStrings();
  const notices = useCallSelector((snapshot) => noticesOf(snapshot, strings), sameNotices);
  if (!notices.length) return null;
  return h("div", { className, "data-finch-notices": "" }, notices.map(({ role, code, text, action }) =>
    h("div", { key: code, "data-finch-notice": code },
      text ? h("p", { role }, text) : null,
      action === "dismiss" ? button(strings.dismiss, call.clearError) : null,
      action === "resumeAudio" ? button(strings.resumeAudio, call.speaker.resume) : null)));
}

export function CaptionsOverlay({ className }: Styled): ReactElement | null {
  const { enabled, lines } = useCaptions(), strings = useStrings();
  if (!enabled) return null;
  return h("div", { className, role: "log", "aria-label": strings.captions, "data-finch-captions": "" },
    lines.map(({ id, name, text }) => h("p", { key: id }, h("b", null, name), " ", text)));
}

function DeviceSelect({ label, devices, value, onSelect }: {
  label: string;
  devices: readonly Device[];
  value?: string;
  onSelect: (deviceId: string) => Promise<void>;
}) {
  const known = devices.some(({ id }) => id === value);
  return h("label", null, label,
    h("select", { value: known ? value : "", onChange: (event: ChangeEvent<HTMLSelectElement>) => void onSelect(event.target.value) },
      h("option", { value: "" }, useStrings().defaultDevice),
      devices.map(({ id, label: name }) => h("option", { key: id, value: id }, name))));
}

export function DeviceSettings({ className }: Styled): ReactElement {
  const { mics, cameras, speakers } = useDevices(), strings = useStrings();
  const mic = useMic(), camera = useCamera(), speaker = useSpeaker();
  return h("section", { className, "aria-label": strings.devices, "data-finch-panel": "devices" },
    h(DeviceSelect, { label: strings.microphone, devices: mics, value: mic.deviceId, onSelect: mic.setDevice }),
    h(DeviceSelect, { label: strings.camera, devices: cameras, value: camera.deviceId, onSelect: camera.setDevice }),
    speaker.canSelect
      ? h(DeviceSelect, { label: strings.speaker, devices: speakers, value: speaker.deviceId, onSelect: speaker.setDevice })
      : null);
}

export function ChatPanel({ className }: Styled): ReactElement {
  const { messages, pinned, unreadCount, send, pin, unpin, markRead } = useChat();
  const strings = useStrings(), { moderate } = useCallSelector(selectCan);
  const [text, setText] = useState("");
  const { pending, submit } = useSubmit(async () => {
    if (!text.trim()) return;
    await send(text);
    setText((current) => (current === text ? "" : current));
  });
  useEffect(() => { if (unreadCount) markRead(); }, [unreadCount, markRead]);
  return h("section", { className, "aria-label": strings.chat, "data-finch-panel": "chat" },
    pinned
      ? h("p", { role: "note", "aria-label": strings.pinnedMessage }, h("b", null, pinned.name), " ", pinned.text,
          moderate ? button(strings.unpin, unpin) : null)
      : null,
    h("ol", { role: "log", "aria-label": strings.chat }, messages.map((message) =>
      h("li", { key: message.id }, h("b", null, message.name), " ", message.text,
        moderate ? button(strings.pin, () => pin(message.id)) : null))),
    h("form", { onSubmit: submit },
      h("input", {
        "aria-label": strings.message,
        value: text,
        maxLength: 4096,
        onChange: (event: ChangeEvent<HTMLInputElement>) => setText(event.target.value),
      }),
      h("button", { type: "submit", disabled: pending || !text.trim() }, strings.send)));
}

export function PeoplePanel({ className }: Styled): ReactElement {
  const participants = useParticipants(), hands = useHands(), lobby = useLobby(), strings = useStrings();
  const { lowerHands } = useCallSelector(selectCan);
  const raised = participants.some(({ isLocal, handRaised }) => isLocal && handRaised);
  return h("section", { className, "aria-label": strings.people, "data-finch-panel": "people" },
    lobby.waiting.length
      ? h("div", { role: "group", "aria-label": strings.waiting },
          h("p", null, strings.waiting, button(strings.admitAll, lobby.admitAll)),
          h("ul", null, lobby.waiting.map((entry) => h("li", { key: entry.id }, entry.name,
            button(strings.admit, () => lobby.admit(entry)),
            button(strings.deny, () => lobby.deny(entry))))))
      : null,
    h("ul", null, participants.map(({ id, name, isLocal, mic, handRaised }) => h("li", { key: id },
      isLocal ? strings.you : name,
      mic.muted ? h("small", null, strings.muted) : null,
      handRaised ? h("span", { role: "img", "aria-label": strings.handRaised }, "✋") : null,
      handRaised && !isLocal && lowerHands ? button(strings.lowerHand, () => hands.lower(id)) : null))),
    button(raised ? strings.lowerHand : strings.raiseHand, () => (raised ? hands.lower() : hands.raise()), { on: raised }));
}

export function ReactionBar({ className }: Styled): ReactElement {
  const { recent, send } = useReactions(), strings = useStrings();
  return h("div", { className, role: "group", "aria-label": strings.reactions, "data-finch-reactions": "" },
    REACTION_EMOJI.map((emoji) => h(Fragment, { key: emoji }, button(emoji, () => send(emoji)))),
    h("output", null, recent.map(({ name, emoji }) => `${name} ${emoji}`).join(" ")));
}

export function PollsPanel({ className }: Styled): ReactElement {
  const { polls, create, vote, close } = usePolls(), strings = useStrings(), { moderate } = useCallSelector(selectCan);
  const [question, setQuestion] = useState(""), [options, setOptions] = useState("");
  const { pending, submit } = useSubmit(async () => {
    await create({ question, options: options.split("\n").filter((option) => option.trim()) });
    setQuestion((current) => (current === question ? "" : current));
    setOptions((current) => (current === options ? "" : current));
  });
  return h("section", { className, "aria-label": strings.polls, "data-finch-panel": "polls" },
    polls.map((poll) => h("div", { key: poll.id, role: "group", "aria-label": poll.question },
      h("p", null, poll.question),
      poll.options.map(({ text, votes }, index) =>
        h(Fragment, { key: index }, button(`${text}: ${votes}`, () => vote(poll.id, index), { disabled: poll.closed }))),
      moderate && !poll.closed ? button(strings.closePoll, () => close(poll.id)) : null)),
    moderate
      ? h("form", { onSubmit: submit },
          h("input", {
            "aria-label": strings.question,
            value: question,
            onChange: (event: ChangeEvent<HTMLInputElement>) => setQuestion(event.target.value),
          }),
          h("textarea", {
            "aria-label": strings.pollOptions,
            value: options,
            onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setOptions(event.target.value),
          }),
          h("button", { type: "submit", disabled: pending || !question.trim() }, strings.createPoll))
      : null);
}

const PANELS = { people: PeoplePanel, chat: ChatPanel, polls: PollsPanel, devices: DeviceSettings };
const PANEL_NAMES = ["people", "chat", "polls", "devices"] as const;

function Panels() {
  const strings = useStrings();
  const count = useCallSelector((snapshot) => snapshot.participantCount), unread = useCallSelector((snapshot) => snapshot.chat.unreadCount);
  const [open, setOpen] = useState<keyof typeof PANELS>();
  const labels = { people: `${strings.people} (${count})`, chat: unread ? `${strings.chat} (${unread})` : strings.chat, polls: strings.polls, devices: strings.devices };
  return h("aside", { "data-finch-panels": "" },
    PANEL_NAMES.map((name) => h("button", {
      key: name,
      type: "button",
      "aria-expanded": open === name,
      onClick: () => setOpen(open === name ? undefined : name),
    }, labels[name])),
    open ? h(PANELS[open]) : null);
}

function Preview() {
  const status = useCallStatus(), { enabled } = useCamera();
  return enabled && status !== "joined" && status !== "reconnecting"
    ? h("div", { "data-finch-tile": "camera", "data-finch-local": "", "data-finch-preview": "" }, h("div", { "data-finch-video": "" }, h(Video)))
    : null;
}

export function Meeting({ strings, className, children }: Styled & { strings?: Partial<Strings>; children?: ReactNode }): ReactElement {
  const status = useCallStatus(), resolved = useMemo(() => resolveStrings(strings), [strings]);
  return h(StringsContext.Provider, { value: resolved },
    h("section", { className, "data-finch-meeting": status },
      children ?? h(Fragment, null,
        h(CallNotice), h(Preview), h(ParticipantGrid), h(CaptionsOverlay), h(Toolbar), h(ReactionBar), h(Panels))));
}
