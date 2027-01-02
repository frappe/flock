import { createServer, request as httpRequest } from "node:http";
import { readFileSync } from "node:fs";
import { resolve, extname } from "node:path";

export function startDemoBackend(defaultPort, portEnv = "DEMO_PORT") {
  const port = Number(process.env[portEnv] ?? defaultPort);
  const gateway = `http://127.0.0.1:${process.env.SERVER_PORT ?? 7880}`;
  const { secret } = JSON.parse(
    readFileSync(
      process.env.FLOCK_CREDENTIALS ?? "../../.dev/data/backend-alpha.json",
      "utf8",
    ),
  );
  let cachedRtpCaps;
  async function getRtpCapabilities() {
    if (cachedRtpCaps) return cachedRtpCaps;
    try {
      const res = await fetch(`${gateway}/v1/rtp-capabilities`);
      if (res.ok) cachedRtpCaps = await res.json();
    } catch {}
    return cachedRtpCaps;
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/join-token") {
        if (
          req.headers.origin &&
          req.headers.origin !== `http://127.0.0.1:${port}` &&
          req.headers.origin !== `http://localhost:${port}` &&
          req.headers.origin !== process.env.PUBLIC_ORIGIN
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        let raw = "";
        for await (const c of req) {
          raw += c;
          if (raw.length > 4096) throw new Error("Body too large");
        }
        const { room, subject } = JSON.parse(raw);
        const selected = await fetch(`${gateway}/v1/sessions/ensure`, {
          method: "POST",
          headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
          body: JSON.stringify({ room, operation_id: crypto.randomUUID() }),
        });
        const session = await selected.json();
        if (!selected.ok) {
          res.writeHead(selected.status, { "content-type": "application/json" });
          res.end(JSON.stringify(session));
          return;
        }
        const result = await fetch(`${gateway}/v1/grants`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ room, subject, session: session.session, incarnation: session.incarnation }),
        });
        res.writeHead(result.status, { "content-type": "application/json" });
        res.end(await result.text());
        return;
      }
      if (req.url === "/config") {
        const rtpCapabilities = await getRtpCapabilities();
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "public, max-age=60");
        const payload = { signaling: "/signal" };
        if (rtpCapabilities) payload.rtpCapabilities = rtpCapabilities;
        res.end(JSON.stringify(payload));
        return;
      }
      const path = new URL(req.url, "http://localhost").pathname;
      if (
        req.method !== "GET" ||
        !(path === "/" || path === "/call" || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(path))
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      const file = resolve("dist", path === "/" ? "index.html" : path === "/call" ? "call.html" : path.slice(1));
      res.setHeader(
        "content-type",
        { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" }[
          extname(file)
        ] ?? "application/octet-stream",
      );
      res.setHeader(
        "cache-control",
        path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
      );
      res.end(readFileSync(file));
    } catch {
      res.writeHead(400);
      res.end(
        JSON.stringify({
          code: "invalid_request",
          message: "Demo request failed",
        }),
      );
    }
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/signal") { socket.destroy(); return; }
    const upstream = httpRequest(gateway + "/signal", { headers: req.headers });
    upstream.on("upgrade", (res, remote, remoteHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(res.headers).map(([k,v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
      if (head.length) remote.write(head);
      if (remoteHead.length) socket.write(remoteHead);
      socket.pipe(remote).pipe(socket);
      remote.on("error", () => socket.destroy());
      socket.on("error", () => remote.destroy());
      socket.on("close", () => remote.destroy());
    });
    upstream.on("error", () => socket.destroy());
    upstream.end();
  });
  server.listen(port, "127.0.0.1", () =>
    console.log(`Demo http://127.0.0.1:${port}`),
  );
}

if (import.meta.main) startDemoBackend(7881);
