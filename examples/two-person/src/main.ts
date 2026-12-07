import { AuthorizationError, Call } from "@finch/core";
const params = new URLSearchParams(location.search);
const requestTimeout = Number(params.get("requestTimeout"));
const call = new Call({
  requestTimeoutMs: Number.isSafeInteger(requestTimeout) && requestTimeout > 0 ? requestTimeout : undefined,
  recovery: params.has("recovery") ? {
    recapture: true,
    freshGrant: async (_reason, signal) => {
      const response = await fetch("/join-token", {signal, method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({
        room: (document.getElementById("room") as HTMLInputElement).value,
        subject: (document.getElementById("subject") as HTMLInputElement).value,
      })});
      if (response.status === 401 || response.status === 403)
        throw new AuthorizationError("action_denied", "Meeting access denied");
      if (!response.ok) throw new Error("Fresh authority unavailable");
      return response.json();
    },
  } : undefined, iceTransportPolicy: params.get("ice") === "relay" ? "relay" : "all", turnTransport: (params.get("turn") ?? undefined) as "udp" | "tcp" | "tls" | undefined });
const $ = (id: string) => document.getElementById(id)!;
const status = (s: string) => {
  $("status").textContent = s;
};
($("subject") as HTMLInputElement).value = crypto.randomUUID();
const error = (e: Error & { code?: string }) =>
  status(`${e.name}: ${e.code ?? ""} ${e.message}`);
call.onError = error;
call.onStateChange = (state) => {
  status(state);
  if (state === "closed") {
    $("remote").replaceChildren();
    ($("local") as HTMLVideoElement).srcObject = null;
  }
};
call.onTrack = (track, id) => {
  const el = document.createElement(track.kind === "video" ? "video" : "audio");
  el.id = id;
  el.autoplay = true;
  if (el instanceof HTMLVideoElement) el.playsInline = true;
  el.srcObject = new MediaStream([track]);
  $("remote").append(el);
  void el.play().catch((error: unknown) => {
    // Replacement can abort an old pending play after the new call is joined.
    if ((error as {name?: string})?.name === 'AbortError' &&
        (!el.isConnected || track.readyState === 'ended' ||
         !(el.srcObject as MediaStream | null)?.getTracks().includes(track))) return;
    status("Click the page to enable remote audio");
  });
};
call.onTrackClosed = (id) => document.getElementById(id)?.remove();
const action = (id: string, fn: () => Promise<unknown>) => {
  $(id).onclick = () => {
    void fn().catch(error);
  };
};
action("join", async () => {
  const room = ($("room") as HTMLInputElement).value,
    subject = ($("subject") as HTMLInputElement).value;
  const res = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room, subject }),
  });
  const grant = await res.json();
  if (!res.ok) throw new Error(grant.message);
  const config = await (await fetch("/config")).json();
  await call.connect(new URL(config.signaling, location.href.replace(/^http/, "ws")).href);
  await call.join(grant);
});
action("camera", async () => {
  const track = await call.publishCamera();
  ($("local") as HTMLVideoElement).srcObject = new MediaStream([track]);
});
action("mic", () => call.publishMic());
action("screen", () => call.publishScreen());
action("stopScreen", () => call.unpublish("screen"));
action("leave", async () => {
  const buttons = [$("join"), $("leave")] as HTMLButtonElement[];
  for (const button of buttons) button.disabled = true;
  try {
    await call.leave();
    $("remote").replaceChildren();
    ($("local") as HTMLVideoElement).srcObject = null;
  } finally {
    for (const button of buttons) button.disabled = false;
  }
});
window.addEventListener("pagehide", () => void call.leave());
// Expose the same SDK instance for the local synthetic-media acceptance test.
Object.assign(window, { finch: call });
