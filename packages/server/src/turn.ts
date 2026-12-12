import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { AuthError, type Grant } from "./auth.js";
import { bootMs } from "./authority/supervisor.js";
import { repoRoot } from "./paths.js";

const credentialLifetimeSeconds = 300;
const remoteProbeMs = 250;
const remoteTimeoutMs = 1000;
const remoteMaxValidityMs = 2000;
const localProcessCacheMs = 20;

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
  let cachedRemoteSecret: string | undefined;
  let localCache: {raw: string; generation: string; heartbeat: number; deadline: number; checkedAt: number; alive: boolean} | undefined;
  async function probe(url: string, secretPath: string) {
    const nonce = randomBytes(16).toString("hex");
    const sent = bootMs();
    try {
      const response = await fetch(`${url}?nonce=${nonce}`, {signal: AbortSignal.timeout(remoteTimeoutMs)});
      const body = Buffer.from(await response.arrayBuffer());
      const secret = (await readFile(secretPath, "utf8")).trim();
      cachedRemoteSecret = secret;
      const expected = createHmac("sha256", secret).update(body).digest();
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
      const raw = readFileSync(healthFile, "ascii");
      const now = bootMs();
      if (localCache && localCache.raw === raw && now - localCache.checkedAt < localProcessCacheMs) {
        if (localCache.alive && localCache.heartbeat <= now + 9 && now + 10 < localCache.deadline) {
          return {status: "ready", generation: localCache.generation};
        }
        return {status: "unavailable"};
      }
      const state = JSON.parse(raw);
      if (typeof state.generation === "string" && state.generation &&
          Number.isSafeInteger(state.heartbeat) && Number.isSafeInteger(state.deadline) &&
          state.processes?.length === 3) {
        const alive = state.processes.every(processAlive);
        localCache = {
          raw,
          generation: state.generation,
          heartbeat: state.heartbeat,
          deadline: state.deadline,
          checkedAt: now,
          alive,
        };
        if (alive && state.heartbeat <= now + 9 && now + 10 < state.deadline) {
          return {status: "ready", generation: state.generation};
        }
      } else {
        localCache = undefined;
      }
    } catch {
      localCache = undefined;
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
      let secret: string;
      if (remoteUrl) {
        if (!available()) return unavailable;
        if (cachedRemoteSecret !== undefined) {
          secret = cachedRemoteSecret;
        } else {
          try {
            secret = readFileSync(secretFile, "utf8").trim();
          } catch {
            return unavailable;
          }
        }
      } else {
        try {
          secret = readFileSync(secretFile, "utf8").trim();
        } catch {
          return unavailable;
        }
        if (!available()) return unavailable;
      }
      const username = `${end}:${grant.project}:${grant.subject}:${grant.jti}`;
      const credential = createHmac("sha1", secret).update(username).digest("base64");
      if (remoteUrl && !available()) return unavailable;
      return {iceServers: [{urls, username, credential}]};
    },
  };
}
