import { createContext, createElement as h, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { type MeetingSession, useMeeting, useTrack, type Participant } from "./index.js";

export type AdaptiveDeliveryOptions = NonNullable<Parameters<MeetingSession["createAdaptiveDelivery"]>[0]>;
type AdaptiveDeliveryController = ReturnType<MeetingSession["createAdaptiveDelivery"]>;
const AdaptiveContext = createContext<AdaptiveDeliveryController | null | undefined>(undefined);
const adaptiveOptions = (v?: boolean | AdaptiveDeliveryOptions) => (typeof v === "object" && v !== null ? v : undefined);

function CameraSlot({
  producerId,
  track,
  controller,
}: {
  producerId: string;
  track?: MediaStreamTrack;
  controller: AdaptiveDeliveryController | null;
}) {
  const ref = useCallback(
    (el: HTMLDivElement | null) => (el && controller ? controller.observe(producerId, el) : undefined),
    [controller, producerId],
  );
  return h(
    "div",
    { ref, className: "jb-camera-slot", "data-producer-id": producerId, "data-video-state": track ? "live" : "paused" },
    track ? h(Track, { track }) : null,
  );
}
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
  notice: (code: string, message: string) => string;
}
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
  notice: (code, message) =>
    ({
      removed: "You were removed from the room.",
      banned: "You are banned from the room.",
      room_ended: "The room has ended.",
      authority_expired: "Your authorization has expired.",
      attachment_replaced: "Meeting moved to another device.",
    })[code] ?? message,
};
type Labels = { strings?: Partial<Strings> };
const labels = (s?: Partial<Strings>) => ({ ...defaultStrings, ...s });
export function Track({
  track,
  local = false,
}: {
  track?: MediaStreamTrack;
  local?: boolean;
}) {
  const ref = useTrack(track);
  return track
    ? h("span", null, h("video", {
        ref,
        autoPlay: true,
        playsInline: true,
        muted: local,
        "aria-label": track.kind === "audio" ? "Audio" : "Video",
        hidden: track.kind === "audio",
      }))
    : null;
}
export function ParticipantTile({
  participant,
}: {
  participant: Participant;
  strings?: Partial<Strings>;
}) {
  const { snapshot } = useMeeting();
  const adaptive = useContext(AdaptiveContext);
  const tracks = snapshot.remoteTracks.filter((t) => t.connection === participant.connection);
  const cameras = adaptive !== undefined
    ? snapshot.publications.filter((p) => p.connection === participant.connection && p.kind === "video" && p.source !== "screen")
    : [];
  const cameraIds = new Set(cameras.map((p) => p.id));
  const trackById = new Map(tracks.map((t) => [t.id, t.track]));
  return h(
    "article",
    { className: "jb-tile", "aria-label": participant.subject },
    h("p", null, participant.subject),
    ...cameras.map((p) => h(CameraSlot, { key: p.id, producerId: p.id, track: trackById.get(p.id), controller: adaptive ?? null })),
    ...tracks.flatMap((t) => (cameraIds.has(t.id) ? [] : [h(Track, { key: t.id, track: t.track })])),
  );
}
export function Notice({ strings }: Labels) {
  const { snapshot } = useMeeting();
  const s = labels(strings);
  return snapshot.error
    ? h(
        "p",
        { role: "alert", "data-code": snapshot.error.code ?? "unknown_error" },
        s.notice(
          snapshot.error.code ?? "unknown_error",
          snapshot.error.message,
        ),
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
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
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
    { disabled: busy || snapshot.state !== "joined" },
    h("legend", null, s.devices),
    h(
      "button",
      {
        type: "button",
        onClick: () =>
          void run(async () => setDevices(await session.devices())),
      },
      s.refresh,
    ),
    session.speakerSupported?h('label',null,'Speaker',h('select',{'aria-label':'Speaker device',onChange:(e:React.ChangeEvent<HTMLSelectElement>)=>void run(()=>session.selectSpeaker(e.target.value))},h('option',{value:''},'Default'),...devices.filter(d=>d.kind==='audiooutput').map(d=>h('option',{key:d.deviceId,value:d.deviceId},d.label||'Speaker')))):null,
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
  const { session, snapshot } = useMeeting();
  const s = labels(strings);
  const enabled = adaptiveDelivery !== false;
  const opts = adaptiveOptions(adaptiveDelivery);
  const [controller, setController] = useState<AdaptiveDeliveryController | null>(null);
  useEffect(() => {
    if (!enabled) { setController(null); return; }
    const next = session.createAdaptiveDelivery(opts);
    setController(next);
    return () => { next.dispose(); setController(null); };
  }, [session, enabled]);
  useEffect(() => {
    if (enabled) controller?.setOptions(opts);
  }, [enabled, controller, opts?.debounceMs, opts?.pauseWhenHidden, opts?.maxVisibleCameras]);
  const remoteParticipants = snapshot.participants.filter((p) => !p.local);
  const tiles = h(
    "div",
    { className: "jb-grid", "aria-label": s.participants },
    h(
      "article",
      { className: "jb-tile" },
      h("p", null, s.local),
      ...Object.entries(snapshot.localTracks).map(([source, track]) =>
        h(Track, { key: source, track, local: true }),
      ),
    ),
    ...remoteParticipants.map((p) =>
      h(ParticipantTile, { key: p.connection, participant: p, strings }),
    ),
  );
  const view = h(
    "section",
    { className: "jb-meeting" },
    h("output", { "aria-label": "Connection state" }, snapshot.state),
    snapshot.recovery === "recovering" ? h("p", {role:"status"}, "Reconnecting…") : null,
    h(Notice, { strings }),
    layout ? layout(tiles) : tiles,
    h(Toolbar, { strings }),
    h(DeviceChooser, { strings }),
    h(DailyPanel),
  );
  return h(AdaptiveContext.Provider, { value: enabled ? controller : undefined }, view);
}

export { REACTION_EMOJI } from './index.js';
export type {Poll,DailyState,ChatMessage,RaisedHand,Reaction,ReactionEmoji} from './index.js';
export function DailyPanel(){
 const {session,snapshot}=useMeeting(),[text,setText]=useState(''),[open,setOpen]=useState(false),[question,setQuestion]=useState(''),[options,setOptions]=useState('');
 const host=['host','cohost'].includes(snapshot.admission?.role??'');
 const run=(work:Promise<unknown>)=>void work.catch(session.reportError);
 return h('aside',{'aria-label':'In-call activity'},
  snapshot.daily.pinned?h('section',{'aria-label':'Pinned message'},snapshot.daily.pinned.text,host?h('button',{onClick:()=>run(session.pinChat(null))},'Unpin'):null):null,
  ...(snapshot.daily.polls??[]).map(p=>h('section',{key:p.id,'aria-label':'Poll'},h('p',null,p.question),...p.options.map((option,i)=>h('button',{key:i,disabled:p.closed,onClick:()=>run(session.votePoll(p.id,i))},`${option}: ${p.tallies[i]}`)),host&&!p.closed?h('button',{onClick:()=>run(session.closePoll(p.id))},'Close poll'):null)),
  host?h('form',{onSubmit:(e:React.FormEvent)=>{e.preventDefault();run(session.createPoll(question,options.split('\n')).then(()=>{setQuestion('');setOptions('');}));}},h('input',{'aria-label':'Poll question',value:question,onChange:(e:React.ChangeEvent<HTMLInputElement>)=>setQuestion(e.target.value)}),h('textarea',{'aria-label':'Poll options, one per line',value:options,onChange:(e:React.ChangeEvent<HTMLTextAreaElement>)=>setOptions(e.target.value)}),h('button',{type:'submit'},'Create poll')):null,

  h('button',{onClick:()=>{setOpen(!open);session.setChatOpen(!open);}},`Chat (${snapshot.unreadChat})`),
  open?h('section',{'aria-label':'Chat'},
   ...snapshot.daily.messages.map(m=>h('p',{key:m.id},`${m.subject}: ${m.text}`,host?h('button',{onClick:()=>run(session.pinChat(m.id))},'Pin message'):null)),
   h('form',{onSubmit:(e:React.FormEvent)=>{e.preventDefault();run(session.sendChat(text).then(()=>setText('')));}},h('input',{'aria-label':'Message',value:text,maxLength:4096,onChange:(e:React.ChangeEvent<HTMLInputElement>)=>setText(e.target.value)}),h('button',{type:'submit'},'Send'))):null,
  h('button',{onClick:()=>run(session.setHand(!snapshot.daily.hands.some(x=>snapshot.participants.some(p=>p.local&&p.connection===x.connection))))},'Raise or lower hand'),
  h('ol',{'aria-label':'Raised hands'},...snapshot.daily.hands.map(hand=>h('li',{key:hand.connection},hand.subject,h('button',{onClick:()=>run(session.setHand(false,hand.connection))},'Lower hand')))),
  ...(['👍','👏','❤️','😂','🎉'] as const).map(emoji=>h('button',{key:emoji,'aria-label':`React ${emoji}`,onClick:()=>run(session.react(emoji))},emoji)),
  h('output',{'aria-label':'Reactions'},snapshot.daily.reactions.map(r=>`${r.subject} ${r.emoji}`).join(' ')));
}

export function Preview() {
  const {snapshot}=useMeeting();
  return h(Track,{track:snapshot.localTracks.camera,local:true});
}
