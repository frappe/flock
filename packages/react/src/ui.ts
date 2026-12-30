import { createContext, createElement as h, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import {
  defaultStrings as baseDefaultStrings,
  resolveParticipantTile,
  type Strings,
} from "@frappe/finch/ui-helpers";
import {
  REACTION_EMOJI,
  useAdaptiveDelivery,
  useDevices,
  useMeeting,
  useTrack,
  type AdaptiveDeliveryController,
  type AdaptiveDeliveryOptions,
  type Participant,
  type Source,
} from "./index.js";

export const defaultStrings: Strings = { ...baseDefaultStrings };
export type { Strings };
const labels = (strings?: Partial<Strings>) => ({ ...defaultStrings, ...strings });
export type { AdaptiveDeliveryOptions } from "./index.js";
const AdaptiveContext = createContext<AdaptiveDeliveryController | null | undefined>(undefined);

function CameraSlot({
  producerId,
  track,
  controller,
  strings,
}: {
  producerId: string;
  track?: MediaStreamTrack;
  controller: AdaptiveDeliveryController | null;
  strings?: Partial<Strings>;
}) {
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const ref = useCallback(
    (el: HTMLDivElement | null) => {
      cleanupRef.current?.();
      cleanupRef.current = el && controller ? controller.observe(producerId, el) : undefined;
    },
    [controller, producerId],
  );
  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
  }, []);
  return h(
    "div",
    {
      ref,
      className: "finch-camera-slot",
      "data-finch-camera-slot": "",
      "data-producer-id": producerId,
      "data-video-state": track ? "live" : "paused",
    },
    track ? h(Track, { track, source: "camera", strings }) : null,
  );
}

type Labels = { strings?: Partial<Strings> };

export function Track({
  track,
  local = false,
  source,
  strings,
}: {
  track?: MediaStreamTrack;
  local?: boolean;
  source?: Source;
  strings?: Partial<Strings>;
}) {
  const [blocked, setBlocked] = useState(false);
  const ref = useTrack<HTMLMediaElement>(track, { onBlocked: setBlocked });
  const s = labels(strings);
  return track
    ? h(
        "span",
        { "data-finch-track": "", "data-finch-source": source },
        ((p) => (track.kind === "audio" ? h("audio", p) : h("video", { ...p, playsInline: true })))({
          ref,
          autoPlay: true,
          muted: local,
          "aria-label": track.kind === "audio" ? "Audio" : "Video",
        }),
        blocked
          ? h(
              "button",
              {
                type: "button",
                onClick: () => void ref.current?.play().then(() => setBlocked(false), () => {}),
              },
              s.enablePlayback ?? "Enable playback",
            )
          : null,
      )
    : null;
}

export function ParticipantTile({
  participant,
  strings,
}: {
  participant: Participant;
  strings?: Partial<Strings>;
}) {
  const { snapshot } = useMeeting();
  const adaptive = useContext(AdaptiveContext);
  const { label, speaking, tracks, pubById, cameras, cameraIds, trackById } = resolveParticipantTile(snapshot, participant, adaptive !== undefined);
  return h(
    "article",
    {
      className: "finch-tile",
      "data-finch-tile": "",
      "data-finch-speaking": speaking ? "" : undefined,
      "aria-label": label,
    },
    h("p", null, label),
    ...cameras.map((p) => h(CameraSlot, { key: p.id, producerId: p.id, track: trackById.get(p.id), controller: adaptive ?? null, strings })),
    ...tracks.flatMap((t) => (cameraIds.has(t.id) ? [] : [h(Track, { key: t.id, track: t.track, source: pubById.get(t.id)?.source, strings })])),
  );
}

export function Notice({ strings }: Labels) {
  const { session, snapshot } = useMeeting();
  const s = labels(strings);
  const code = snapshot.error?.code ?? "unknown_error";
  return snapshot.error
    ? h(
        "div",
        { "data-finch-notice": "", "data-code": code },
        h("p", { role: "alert", "data-code": code }, s.notice(code, snapshot.error.message)),
        h("button", { type: "button", "data-finch-dismiss": "", onClick: () => session.clearError() }, s.dismiss ?? "Dismiss"),
      )
    : null;
}

export function Toolbar({ strings }: Labels) {
  const { session, snapshot } = useMeeting();
  const s = labels(strings);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const run = (key: string, fn: () => Promise<unknown>) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    void fn()
      .catch(session.reportError)
      .finally(() =>
        setBusyKeys((prev) => {
          const next = new Set(prev);
          next.delete(key);
          return next;
        }),
      );
  };
  const leaving = busyKeys.has("leave");
  return h(
    "div",
    { role: "toolbar", "aria-label": s.controls },
    ...(["mic", "camera", "screen"] as const).map((source) =>
      h(
        "button",
        {
          key: source,
          type: "button",
          disabled: leaving || busyKeys.has(source) || snapshot.state !== "joined",
          "aria-pressed": !!snapshot.localTracks[source],
          onClick: () =>
            run(source, () => session.setSource(source, !snapshot.localTracks[source])),
        },
        s[source],
      ),
    ),
    h(
      "button",
      {
        type: "button",
        disabled:
          leaving || snapshot.state === "idle" || (snapshot.state === "closed" && snapshot.recovery !== "recovering"),
        onClick: () => run("leave", session.leave),
      },
      s.leave,
    ),
  );
}

export function DeviceChooser({ strings }: Labels) {
  const { session, snapshot } = useMeeting();
  const s = labels(strings);
  const { devices, refresh } = useDevices();
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      session.reportError(e);
    } finally {
      setBusy(false);
    }
  };
  return h(
    "fieldset",
    { disabled: busy, "data-finch-devices": "" },
    h("legend", null, s.devices),
    h(
      "button",
      {
        type: "button",
        onClick: () => void run(refresh),
      },
      s.refresh,
    ),
    session.speakerSupported
      ? h(
          "label",
          null,
          "Speaker",
          h(
            "select",
            {
              "aria-label": "Speaker device",
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) => void run(() => session.selectSpeaker(e.target.value)),
            },
            h("option", { value: "" }, "Default"),
            ...devices.filter((d) => d.kind === "audiooutput").map((d) => h("option", { key: d.deviceId, value: d.deviceId }, d.label || "Speaker")),
          ),
        )
      : null,
    ...(["mic", "camera"] as const).map((source) =>
      h(
        "label",
        { key: source },
        s[source],
        h(
          "select",
          {
            "aria-label": s[source] + " device",
            value: snapshot.localTracks[source]?.getSettings().deviceId ?? "",
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
              void run(() =>
                session.selectDevice(
                  source,
                  e.currentTarget.value,
                ),
              ),
          },
          h("option", { value: "", disabled: true }, s.devices),
          ...devices
            .filter(
              (d) =>
                d.kind === (source === "mic" ? "audioinput" : "videoinput"),
            )
            .map((d, i) =>
              h(
                "option",
                { key: d.deviceId, value: d.deviceId },
                d.label || s[source] + " " + (i + 1),
              ),
            ),
        ),
      ),
    ),
  );
}

export function Meeting({
  strings,
  layout,
  adaptiveDelivery,
}: {
  strings?: Partial<Strings>;
  layout?: (tiles: ReactNode) => ReactNode;
  adaptiveDelivery?: boolean | AdaptiveDeliveryOptions;
}): ReactNode {
  const { snapshot } = useMeeting();
  const s = labels(strings);
  const enabled = adaptiveDelivery !== false;
  const controller = useAdaptiveDelivery(adaptiveDelivery);
  const remoteParticipants = snapshot.participants.filter((p) => !p.local);
  const tiles = h(
    "div",
    { className: "finch-grid", "data-finch-grid": "", "aria-label": s.participants },
    h(
      "article",
      { className: "finch-tile", "data-finch-tile": "", "data-finch-local": "" },
      h("p", null, s.local),
      ...(["camera", "screen"] as const).flatMap((source) => {
        const track = snapshot.localTracks[source];
        return track ? [h(Track, { key: source, track, local: true, source, strings })] : [];
      }),
    ),
    ...remoteParticipants.map((p) =>
      h(ParticipantTile, { key: p.connection, participant: p, strings }),
    ),
  );
  const view = h(
    "section",
    { className: "finch-meeting", "data-finch-meeting": "", "data-finch-quality": snapshot.connectionQuality.quality },
    h("output", { "aria-label": "Connection state" }, snapshot.state),
    snapshot.recovery === "recovering" ? h("p", { role: "status" }, "Reconnecting…") : null,
    h(Notice, { strings }),
    layout ? layout(tiles) : tiles,
    h(Toolbar, { strings }),
    h(DeviceChooser, { strings }),
    h(DailyPanel),
  );
  return h(AdaptiveContext.Provider, { value: enabled ? controller : undefined }, view);
}

export { REACTION_EMOJI } from "./index.js";
export type { Poll, DailyState, ChatMessage, RaisedHand, Reaction, ReactionEmoji } from "./index.js";
export function DailyPanel() {
  const { session, snapshot } = useMeeting(), [text, setText] = useState(""), [open, setOpen] = useState(false), [question, setQuestion] = useState(""), [options, setOptions] = useState("");
  const [creating, setCreating] = useState(false), [sending, setSending] = useState(false);
  const pending = useRef({poll:false,chat:false});
  const submitPoll = (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current.poll || !question.trim()) return;
    pending.current.poll = true;
    setCreating(true);
    run(session.createPoll(question, options.split("\n")).then(() => {
      setQuestion(current => current === question ? "" : current);
      setOptions(current => current === options ? "" : current);
    }).finally(() => { pending.current.poll = false; setCreating(false); }));
  };
  const submitChat = (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current.chat || !text.trim()) return;
    pending.current.chat = true;
    setSending(true);
    run(session.sendChat(text).then(() => setText(current => current === text ? "" : current)).finally(() => { pending.current.chat = false; setSending(false); }));
  };
  const host = ["host", "cohost"].includes(snapshot.admission?.role ?? "");
  const run = (work: Promise<unknown>) => void work.catch(session.reportError);
  const isLocal = (connection: string) => snapshot.participants.some((p) => p.local && p.connection === connection);
  return h(
    "aside",
    { "aria-label": "In-call activity", "data-finch-daily": "" },
    snapshot.daily.pinned ? h("section", { "aria-label": "Pinned message" }, snapshot.daily.pinned.text, host ? h("button", { onClick: () => run(session.pinChat(null)) }, "Unpin") : null) : null,
    ...(snapshot.daily.polls ?? []).map((p) => h("section", { key: p.id, "aria-label": "Poll" }, h("p", null, p.question), ...p.options.map((option, i) => h("button", { key: i, disabled: p.closed, onClick: () => run(session.votePoll(p.id, i)) }, `${option}: ${p.tallies[i]}`)), host && !p.closed ? h("button", { onClick: () => run(session.closePoll(p.id)) }, "Close poll") : null)),
    host ? h("form", { onSubmit: submitPoll }, h("input", { "aria-label": "Poll question", value: question, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setQuestion(e.target.value) }), h("textarea", { "aria-label": "Poll options, one per line", value: options, onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => setOptions(e.target.value) }), h("button", { type: "submit", disabled: creating || !question.trim() }, "Create poll")) : null,
    h("button", { onClick: () => { setOpen(!open); session.setChatOpen(!open); } }, `Chat (${snapshot.unreadChat})`),
    open
      ? h(
          "section",
          { "aria-label": "Chat" },
          ...snapshot.daily.messages.map((m) => h("p", { key: m.id }, `${m.subject}: ${m.text}`, host ? h("button", { onClick: () => run(session.pinChat(m.id)) }, "Pin message") : null)),
          h("form", { onSubmit: submitChat }, h("input", { "aria-label": "Message", value: text, maxLength: 4096, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setText(e.target.value) }), h("button", { type: "submit", disabled: sending || !text.trim() }, "Send")),
        )
      : null,
    h("button", { onClick: () => run(session.setHand(!snapshot.daily.hands.some((x) => isLocal(x.connection)))) }, "Raise or lower hand"),
    h("ol", { "aria-label": "Raised hands" }, ...snapshot.daily.hands.map((hand) => h("li", { key: hand.connection }, hand.subject, host || isLocal(hand.connection) ? h("button", { onClick: () => run(session.setHand(false, hand.connection)) }, "Lower hand") : null))),
    ...REACTION_EMOJI.map((emoji) => h("button", { key: emoji, "aria-label": `React ${emoji}`, onClick: () => run(session.react(emoji)) }, emoji)),
    h("output", { "aria-label": "Reactions" }, snapshot.daily.reactions.map((r) => `${r.subject} ${r.emoji}`).join(" ")),
  );
}

export function Preview() {
  const { snapshot } = useMeeting();
  return h(Track, { track: snapshot.localTracks.camera, local: true, source: "camera" });
}
