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
const remoteMaxBodyBytes = 4096;
const healthKeyDomain = "flock-turn-health-v1";
const minTurnSecretLength = 16;

async function readBoundedBody(response: Response, limit: number): Promise<Buffer | undefined> {
  const headerLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(headerLen) && headerLen > limit) return undefined;
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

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
  let remote: {generation: string; deadline: number; secret: string} | undefined;
  let localParsed: {raw: string; generation: string; heartbeat: number; deadline: number; processes: {pid: number; started: string}[]} | undefined;
  async function probe(url: string, secretPath: string) {
    const nonce = randomBytes(16).toString("hex");
    const sent = bootMs();
    try {
      let authToken = process.env.TURN_HEALTH_AUTH_TOKEN?.trim();
      if (!authToken && process.env.TURN_HEALTH_AUTH_TOKEN_FILE) {
        authToken = (await readFile(process.env.TURN_HEALTH_AUTH_TOKEN_FILE, "utf8").catch(() => "")).trim();
      }
      const headers = authToken ? { authorization: `Bearer ${authToken}` } : undefined;
      const response = await fetch(`${url}?nonce=${nonce}`, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(remoteTimeoutMs),
      });
      const body = await readBoundedBody(response, remoteMaxBodyBytes);
      const secret = (await readFile(secretPath, "utf8")).trim();
      if (!body || secret.length < minTurnSecretLength) {
        remote = undefined;
        return;
      }
      const derivedKey = createHmac("sha256", secret).update(healthKeyDomain).digest();
      const expected = createHmac("sha256", derivedKey).update(body).digest();
      const signature = Buffer.from(response.headers.get("x-flock-signature") ?? "", "hex");
      if (response.status !== 200 || signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
        remote = undefined;
        return;
      }
      const state = JSON.parse(body.toString("utf8"));
      remote = state.nonce === nonce && state.status === "ready" && typeof state.generation === "string" &&
        state.generation && Number.isSafeInteger(state.remainingMs) && state.remainingMs > 0
        ? {generation: state.generation, deadline: sent + Math.min(state.remainingMs, remoteMaxValidityMs), secret}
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
      if (localParsed?.raw !== raw) {
        const s = JSON.parse(raw);
        localParsed = typeof s.generation === "string" && s.generation &&
          Number.isSafeInteger(s.heartbeat) && Number.isSafeInteger(s.deadline) &&
          Array.isArray(s.processes) && s.processes.length === 3
          ? {raw, generation: s.generation, heartbeat: s.heartbeat, deadline: s.deadline, processes: s.processes}
          : undefined;
      }
      if (localParsed?.processes.every(processAlive)) {
        const now = bootMs();
        if (localParsed.heartbeat <= now + 9 && now + 10 < localParsed.deadline)
          return {status: "ready", generation: localParsed.generation};
      }
    } catch {
      localParsed = undefined;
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
      const username = `${end}:${grant.project}:${grant.subject}:${grant.jti}`;
      if (remoteUrl) {
        const current = remote;
        if (!current || current.secret.length < minTurnSecretLength || bootMs() >= current.deadline) return unavailable;
        const credential = createHmac("sha1", current.secret).update(username).digest("base64");
        return bootMs() < current.deadline ? {iceServers: [{urls, username, credential}]} : unavailable;
      }
      let secret: string;
      try { secret = readFileSync(secretFile, "utf8").trim(); } catch { return unavailable; }
      if (secret.length < minTurnSecretLength) return unavailable;
      const credential = createHmac("sha1", secret).update(username).digest("base64");
      return available() ? {iceServers: [{urls, username, credential}]} : unavailable;
    },
  };
}
