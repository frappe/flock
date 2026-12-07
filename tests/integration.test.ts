import {nodeControl} from './fixtures/node-control.js';
const fixture=await nodeControl(import.meta.url);
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { start } from "../packages/server/src/index.js";
import { decodeRawData } from "../packages/server/src/ws-data.js";
function client(url: string) {
  const ws = new WebSocket(url);
  let id = 0;
  const waits = new Map<number, (m: any) => void>();
  ws.on("message", (raw) => {
    const m = JSON.parse(decodeRawData(raw));
    waits.get(m.id)?.(m);
    waits.delete(m.id);
  });
  return {
    ws,
    ready: new Promise<void>((r, j) => {
      ws.on("open", r);
      ws.on("error", j);
    }),
    request(method: string, data: unknown) {
      return new Promise<any>((r, j) => {
        const n = ++id;
        const timer = setTimeout(() => j(new Error("RPC timeout")), 5000);
        waits.set(n, (m) => {
          clearTimeout(timer);
          r(m);
        });
        ws.send(JSON.stringify({ id: n, method, data }));
      });
    },
  };
}
test("real gateway rejects cross-project/room join, read and signaling; expires/replays grants", async () => {
  const room = `same-${randomUUID()}`;
  const app = await start({
    port: Number(process.env.TEST_SERVER_PORT ?? 7888),
    rtcPort: Number(process.env.TEST_RTC_PORT ?? 50099),
  });
  const address = app.server.address() as { port: number };
  const base = `http://127.0.0.1:${address.port}`;
  const sockets: WebSocket[] = [];
  try {
    const [alpha, beta] = fixture.projects;
    const mint = async (
      secret: string,
      room: string,
      subject: string,
      extra = {},
    ) => {
      const r = await fetch(base + "/v1/grants", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify({ room, subject, ...extra }),
      });
      return { status: r.status, ...(await r.json()) };
    };
    const a = await mint(alpha.secret, room, "alice");
    const b = await mint(beta.secret, room, "bob");
    assert.equal(
      (await mint(beta.secret, room, "bob", { project: alpha.id })).status,
      403,
    );
    const read = (secret: string, project: string) =>
      fetch(`${base}/v1/projects/${project}/rooms/${room}`, {
        headers: { authorization: `Bearer ${secret}` },
      });
    assert.equal((await read(alpha.secret, alpha.id)).status, 200);
    assert.equal((await fetch(`${base}/v1/projects/${alpha.id}/rooms/never-created`, {
      headers: {authorization: `Bearer ${alpha.secret}`},
    })).status, 404);
    assert.equal((await read(beta.secret, alpha.id)).status, 403);
    assert.equal(
      (
        await fetch(`${base}/v1/projects/${alpha.id}/rooms/${room}`, {
          headers: { authorization: `Bearer ${b.token}` },
        })
      ).status,
      403,
    );
    const c = client(base.replace("http:", "ws:") + "/signal");
    sockets.push(c.ws);
    await c.ready;
    for (const data of [
      { token: b.token, project: alpha.id, room: room },
      { token: a.token, project: alpha.id, room: "wrong" },
    ])
      assert.equal(
        (await c.request("join", { ...data, protocol: 1 })).error.code,
        "scope_mismatch",
      );
    assert.equal(
      (
        await c.request("join", {
          token: a.token,
          project: alpha.id,
          room: room,
          protocol: 99,
        })
      ).error.code,
      "unsupported_protocol",
    );
    assert.ok(
      (
        await c.request("join", {
          token: a.token,
          project: alpha.id,
          room: room,
          protocol: 1,
        })
      ).result.rtpCapabilities,
    );
    assert.equal(
      (
        await c.request("createTransport", {
          project: beta.id,
          direction: "send",
        })
      ).error.code,
      "scope_mismatch",
    );
    const d = client(base.replace("http:", "ws:") + "/signal");
    sockets.push(d.ws);
    await d.ready;
    assert.equal(
      (
        await d.request("join", {
          token: a.token,
          project: alpha.id,
          room: room,
          protocol: 1,
        })
      ).error.code,
      "grant_replayed",
    );
    assert.ok(
      (
        await d.request("join", {
          token: b.token,
          project: beta.id,
          room: room,
          protocol: 1,
        })
      ).result.rtpCapabilities,
    );
    const transport = (
      await c.request("createTransport", { direction: "recv" })
    ).result;
    assert.equal(
      (
        await d.request("connectTransport", {
          transportId: transport.id,
          dtlsParameters: {},
        })
      ).error.code,
      "scope_mismatch",
    );
    const betaRecv = (await d.request("createTransport", { direction: "recv" }))
      .result;
    assert.equal(
      (
        await d.request("consume", {
          transportId: betaRecv.id,
          producerId: "another-project",
          rtpCapabilities: {},
        })
      ).error.code,
      "scope_mismatch",
    );
    const expiryRoom = `expiry-${Date.now()}`;
    const short = await mint(alpha.secret, expiryRoom, "eve", { ttl: 2 });
    const e = client(base.replace("http:", "ws:") + "/signal");
    sockets.push(e.ws);
    await e.ready;
    const closed = new Promise<number>((r) =>
      e.ws.on("close", (code) => r(code)),
    );
    await e.request("join", {
      token: short.token,
      project: alpha.id,
      room: expiryRoom,
      protocol: 1,
    });
    assert.equal(await closed, 4003);
    assert.ok((await c.request("leave", {})).result);
  } finally {
    for (const s of sockets) s.terminate();
    await app.close();
  }
});
