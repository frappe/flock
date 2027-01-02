import { Call, CallError, type GrantRequest, type JoinGrant } from "@frappe/finch";

const params = new URLSearchParams(location.search);
const find = <T extends Element>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
};

const call = new Call({ relay: params.get("ice") === "relay" ? "udp" : "auto" });
const room = find<HTMLInputElement>("#room");
const grid = find<HTMLElement>("#grid");
const tiles = new Map<string, { element: HTMLVideoElement; detach: () => void }>();

async function fetchGrant(roomName: string, { clientId, signal }: GrantRequest): Promise<JoinGrant> {
  const response = await fetch("/join-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ room: roomName, subject: clientId }),
    signal,
  });
  if (response.status === 401 || response.status === 403) {
    throw new CallError("access_denied", "You cannot join this call");
  }
  if (!response.ok) throw new Error(`Grant request failed with ${response.status}`);
  return response.json();
}

function renderTiles() {
  const wanted = call.snapshot.participants.flatMap(({ id, screen }) => [
    { key: `${id}:camera`, id, source: "camera" as const },
    ...(screen.enabled ? [{ key: `${id}:screen`, id, source: "screen" as const }] : []),
  ]);
  const keys = new Set(wanted.map((tile) => tile.key));
  for (const [key, tile] of tiles) {
    if (keys.has(key)) continue;
    tile.detach();
    tile.element.remove();
    tiles.delete(key);
  }
  for (const { key, id, source } of wanted) {
    if (tiles.has(key)) continue;
    const element = document.createElement("video");
    element.dataset.participant = id;
    element.dataset.source = source;
    grid.append(element);
    tiles.set(key, { element, detach: call.video.attach(element, id, source) });
  }
}

function render() {
  const { status, mic, screen, error } = call.snapshot;
  find("#status").textContent = error?.message ?? status;
  find("#mute").textContent = mic.muted ? "Unmute" : "Mute";
  find("#screen").textContent = screen.enabled ? "Stop sharing" : "Share screen";
  renderTiles();
}

const on = (id: string, action: () => Promise<void>) => {
  find<HTMLButtonElement>(id).onclick = () => {
    action().catch((error: Error) => {
      find("#status").textContent = error.message;
    });
  };
};

call.subscribe(render);
on("#join", () => {
  const roomName = room.value;
  return call.join({ getGrant: (request) => fetchGrant(roomName, request), mic: true, camera: true });
});
on("#mute", call.mic.toggleMute);
on("#camera", call.camera.toggle);
on("#screen", () => (call.snapshot.screen.enabled ? call.screen.stop() : call.screen.start()));
on("#leave", call.leave);
window.addEventListener("pagehide", () => void call.leave());
Object.assign(window, { call });
