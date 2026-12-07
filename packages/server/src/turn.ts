import { readFileSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { AuthError, type Grant } from "./auth.js";
import { bootMs } from "./authority/supervisor.js";
import { repoRoot } from "./paths.js";

const credentialLifetimeSeconds = 300;
// Remote TURN health (ADR 0035): probe often enough that one lost reply does
// not lapse a heartbeat window, and never trust a reply for longer than this.
const remoteProbeMs = 250;
const remoteTimeoutMs = 1000;
const remoteMaxValidityMs = 2000;

function processAlive({pid, started}: {pid: number; started: string}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof started !== "string") return false;
  const stat = readFileSync(`/proc/${pid}/stat`, "ascii");
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return fields[0] !== "Z" && fields[0] !== "X" && fields[19] === started;
}

export function turnAuthority() {
  const secretFile = process.env.TURN_SECRET_FILE;
  const healthFile = process.env.TURN_HEALTH_FILE ?? resolve(repoRoot, ".dev/turn-health.json");
  const urls = (process.env.TURN_URLS ?? "turn:127.0.0.1:3478?transport=udp").split(",");
  const remoteUrl = process.env.TURN_HEALTH_URL;
  let remote: {generation: string; deadline: number} | undefined;
  async function probe(url: string, secretPath: string) {
    const nonce = randomBytes(16).toString("hex");
    // Count validity from before the request so transit delay only shortens it.
    const sent = bootMs();
    try {
      const response = await fetch(`${url}?nonce=${nonce}`, {signal: AbortSignal.timeout(remoteTimeoutMs)});
      const body = Buffer.from(await response.arrayBuffer());
      const expected = createHmac("sha256", readFileSync(secretPath, "utf8").trim()).update(body).digest();
      const signature = Buffer.from(response.headers.get("x-flock-signature") ?? "", "hex");
      if (response.status !== 200 || signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
        remote = undefined;
        return;
      }
      const state = JSON.parse(body.toString("utf8"));
      remote = state.nonce === nonce && state.status === "ready" && typeof state.generation === "string" &&
        state.generation && Number.isSafeInteger(state.remainingMs) && state.remainingMs > 0
        ? {generation: state.generation, deadline: sent + Math.min(state.remainingMs, remoteMaxValidityMs)}
        : undefined;
    } catch {
      // An unreachable TURN host keeps the last signed window, which then lapses.
    }
  }
  if (remoteUrl && secretFile) {
    const loop = () => void probe(remoteUrl, secretFile).finally(() => setTimeout(loop, remoteProbeMs).unref());
    loop();
  }
  function health(): {status: "disabled" | "unavailable"} | {status: "ready"; generation: string} {
    if (!secretFile) return {status: "disabled"};
    if (remoteUrl) return remote && bootMs() < remote.deadline ? {status: "ready", generation: remote.generation} : {status: "unavailable"};
    try {
      const state = JSON.parse(readFileSync(healthFile, "ascii"));
      if (typeof state.generation === "string" && state.generation &&
          Number.isSafeInteger(state.heartbeat) && Number.isSafeInteger(state.deadline) &&
          state.processes?.length === 3 && state.processes.every(processAlive)) {
        const now = bootMs();
        // /proc/uptime floors to a centisecond. Reserve that rounding margin
        // at the stale edge and tolerate it when a heartbeat was just published.
        if (state.heartbeat <= now + 9 && now + 10 < state.deadline)
          return {status: "ready", generation: state.generation};
      }
    } catch {
      // Startup, corrupt state and process loss all deny credential issuance.
    }
    return {status: "unavailable"};
  }
  function available() {
    return health().status !== "unavailable";
  }
  return {
    health,
    available,
    credentials(grant: Grant) {
      if (!secretFile) return {iceServers: []};
      const now = Math.floor(Date.now() / 1000);
      const end = Math.min(grant.exp, now + credentialLifetimeSeconds);
      if (end <= now) throw new AuthError("authority_expired", "TURN credential deadline passed");
      const unavailable = {iceServers: [], relayUnavailable: true};
      if (!available()) return unavailable;
      const username = `${end}:${grant.project}:${grant.subject}:${grant.jti}`;
      const secret = readFileSync(secretFile, "utf8").trim();
      const credential = createHmac("sha1", secret).update(username).digest("base64");
      if (!available()) return unavailable;
      return {iceServers: [{urls, username, credential}]};
    },
  };
}
