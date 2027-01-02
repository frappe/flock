import { attachTrack } from "../../../packages/core/src/attach-track.js";
import { AuthorizationError, Call } from "../../../packages/core/src/index.js";
const params = new URLSearchParams(location.search);
const requestTimeout = Number(params.get("requestTimeout"));
const $ = (id: string) => document.getElementById(id)!;
const $input = (id: string) => {
  const el = $(id);
  if (!(el instanceof HTMLInputElement)) throw new Error(`Expected input#${id}`);
  return el;
};
const $video = (id: string) => {
  const el = $(id);
  if (!(el instanceof HTMLVideoElement)) throw new Error(`Expected video#${id}`);
  return el;
};
const $button = (id: string) => {
  const el = $(id);
  if (!(el instanceof HTMLButtonElement)) throw new Error(`Expected button#${id}`);
  return el;
};
const turnParam = params.get("turn");
const turnTransport = turnParam === "udp" || turnParam === "tcp" || turnParam === "tls" ? turnParam : undefined;
const codecParam = params.get("videoCodec");
const videoCodec =
  codecParam === "auto" || codecParam === "vp9" || codecParam === "av1" || codecParam === "h264" || codecParam === "vp8"
    ? codecParam
    : undefined;
const call = new Call({
  videoCodec,
  requestTimeoutMs: Number.isSafeInteger(requestTimeout) && requestTimeout > 0 ? requestTimeout : undefined,
  recovery: params.has("recovery") ? {
    recapture: true,
    freshGrant: async (_reason, signal) => {
      const response = await fetch("/join-token", {signal, method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({
        room: $input("room").value,
        subject: $input("subject").value,
      })});
      if (response.status === 401 || response.status === 403)
        throw new AuthorizationError("action_denied", "Meeting access denied");
      if (!response.ok) throw new Error("Fresh authority unavailable");
      return response.json();
    },
  } : undefined, iceTransportPolicy: params.get("ice") === "relay" ? "relay" : "all", turnTransport });
void call.preloadMedia();
let signalingPath = "/signal";
void fetch("/config")
  .then((r) => (r.ok ? r.json() : null))
  .then((cfg) => {
    if (typeof cfg?.signaling === "string") signalingPath = cfg.signaling;
    if (cfg?.rtpCapabilities) void call.preloadMedia(cfg.rtpCapabilities);
  })
  .catch(() => {});
const status = (s: string) => {
  $("status").textContent = s;
};
$input("subject").value = crypto.randomUUID();
const error = (e: Error & { code?: string }) =>
  status(`${e.name}: ${e.code ?? ""} ${e.message}`);
call.onError = error;
const detachments = new Map<string, () => void>();
const clearRemote = () => {
  for (const detach of detachments.values()) detach();
  detachments.clear();
  $("remote").replaceChildren();
};
call.onLocalTracks = (tracks) => {
  const local = $video("local");
  const stream = local.srcObject;
  const current = stream instanceof MediaStream ? stream.getVideoTracks()[0] : undefined;
  if (tracks.camera && current !== tracks.camera) {
    local.srcObject = new MediaStream([tracks.camera]);
    void local.play().catch(() => {});
  } else if (!tracks.camera && current) {
    local.srcObject = null;
  }
};
call.onStateChange = (state) => {
  status(state);
  if (state === "closed") {
    clearRemote();
    $video("local").srcObject = null;
  }
};
call.onTrack = (track, id, connection) => {
  const publications = call.getPublications();
  const replaced = publications.find((p) => p.id === id)?.source === "screen"
    ? publications.find((p) => p.source === "screen" && p.connection === connection && p.id !== id && detachments.has(p.id))
    : undefined;
  const kept = replaced && document.getElementById(replaced.id);
  if (kept instanceof HTMLVideoElement) {
    detachments.get(replaced!.id)?.();
    detachments.delete(replaced!.id);
    kept.id = id;
    detachments.set(id, attachTrack(kept, track, () => status("Click the page to enable remote audio")));
    return;
  }
  detachments.get(id)?.();
  detachments.delete(id);
  const el = document.createElement(track.kind === "video" ? "video" : "audio");
  el.id = id;
  el.autoplay = true;
  if (el instanceof HTMLVideoElement) el.playsInline = true;
  $("remote").append(el);
  detachments.set(
    id,
    attachTrack(el, track, () => status("Click the page to enable remote audio")),
  );
};
call.onTrackClosed = (id) => {
  detachments.get(id)?.();
  detachments.delete(id);
  document.getElementById(id)?.remove();
};
const action = (id: string, fn: () => Promise<unknown>) => {
  $(id).onclick = () => {
    void fn().catch(error);
  };
};
action("join", async () => {
  const joinBtn = $button("join");
  joinBtn.disabled = true;
  try {
    const room = $input("room").value,
      subject = $input("subject").value;
    const signalUrl = new URL(signalingPath, location.href.replace(/^http/, "ws")).href;
    const [res] = await Promise.all([
      fetch("/join-token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ room, subject }),
      }),
      call.connect(signalUrl),
    ]);
    const grant = await res.json();
    if (!res.ok) {
      await call.leave().catch(() => {});
      throw new Error(grant.message);
    }
    await call.join(grant);
  } finally {
    joinBtn.disabled = false;
  }
});
action("camera", async () => {
  const track = await call.publishCamera();
  const local = $video("local");
  const stream = local.srcObject;
  if (!(stream instanceof MediaStream) || stream.getVideoTracks()[0] !== track) {
    local.srcObject = new MediaStream([track]);
  }
});
action("mic", () => call.publishMic());
action("screen", () => call.publishScreen());
action("stopScreen", () => call.unpublish("screen"));
action("leave", async () => {
  const buttons = [$button("join"), $button("leave")];
  for (const button of buttons) button.disabled = true;
  try {
    await call.leave();
    clearRemote();
    $video("local").srcObject = null;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
});
window.addEventListener("pagehide", () => void call.leave());
Object.assign(window, { finch: call });
