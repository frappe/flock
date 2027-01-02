import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
test("two packed-SDK clients exchange audio/video, screen and leave/rejoin", async ({
  browser,
}) => {
  const firefox=browser.browserType().name()==="firefox";
  const context = await browser.newContext(firefox?{}:{ permissions: ["camera", "microphone"] });
  if(firefox)await context.addInitScript(()=>{
    navigator.mediaDevices.getDisplayMedia=async()=>{
      const canvas=document.createElement("canvas");canvas.width=640;canvas.height=360;
      const ctx=canvas.getContext("2d")!;let frame=0;
      const timer=setInterval(()=>{ctx.fillStyle=frame++%2?"#06f":"#f06";ctx.fillRect(0,0,640,360);},100);
      const stream=canvas.captureStream(10);
      stream.getVideoTracks()[0].addEventListener("ended",()=>clearInterval(timer));
      return stream;
    };
  });
  const room="acceptance-"+randomUUID();
  const a = await context.newPage(),
    b = await context.newPage();
  const base = process.env.PUBLIC_DEMO_URL ?? `http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}`;
  for (const [page, subject] of [
    [a, "alice"],
    [b, "bob"],
  ] as const) {
    await page.goto(base + (process.env.TEST_ICE === "relay" ? `?ice=relay&turn=${process.env.TEST_TURN ?? "udp"}` : ""));
    await page.locator("#subject").fill(subject);
    await page.locator("#room").fill(room);
    await page.locator("#join").click();
    await expect(page.locator("#status")).toHaveText("joined");
  }
  for (const page of [a, b]) {
    await page.locator("#camera").click();
    await page.locator("#mic").click();
  }
  const stats = async (page: typeof a) =>
    page.evaluate(
      async () =>
        (await (window as any).finch.inboundStats()) as {
          kind: string;
          bytesReceived: number;
        }[],
    );
  for (const page of [a, b]) {
    await expect
      .poll(async () => {
        const s = await stats(page);
        return ["audio", "video"].every((k) =>
          s.some((v) => v.kind === k && v.bytesReceived > 0),
        );
      })
      .toBe(true);
    const first = await stats(page);
    await expect
      .poll(async () => {
        const s = await stats(page);
        return first.every((old) =>
          s.some(
            (v) => v.kind === old.kind && v.bytesReceived > old.bytesReceived,
          ),
        );
      })
      .toBe(true);
    console.log("Inbound RTP increasing:", JSON.stringify(await stats(page)));
  }
  for (const page of [a, b]) {
    const pairs = await page.evaluate(() => (window as any).finch.selectedCandidates());
    console.log("Selected candidates:", JSON.stringify(pairs));
    expect(pairs).toHaveLength(2);
    for (const pair of pairs) {
      expect((pair.remote.address??pair.remote.ip)).toBe(process.env.EXPECT_SFU_IP ?? "127.0.0.1");
      if (process.env.TEST_ICE === "relay") {
        expect(pair.local.candidateType).toBe(process.env.EXPECT_HAIRPIN_PRFLX === "1" ? "prflx" : "relay");
        if(!firefox||pair.local.url!==undefined)expect(pair.local.url).toContain(process.env.TEST_TURN === "tls" ? "turns:" : "turn:");
        if(!firefox||pair.local.relayProtocol!==undefined)expect(pair.local.relayProtocol).toBe(process.env.TEST_TURN ?? "udp");
      }
    }
  }
  await a.locator("#screen").click();
  await expect(b.locator("#remote video")).toHaveCount(2);
  await expect
    .poll(
      async () =>
        (await stats(b)).filter(
          (s) => s.kind === "video" && s.bytesReceived > 0,
        ).length,
    )
    .toBe(2);
  await a.locator("#stopScreen").click();
  await expect(b.locator("#remote video")).toHaveCount(1);
  await b.locator("#leave").click();
  await expect(b.locator("#status")).toHaveText("closed");
  await expect(a.locator("#remote video")).toHaveCount(0);
  await b.locator("#join").click();
  await expect(b.locator("#status")).toHaveText("joined");
  await expect(b.locator("#remote video")).toHaveCount(1);
  for (const page of [a, b]) await page.locator("#leave").click();
  await context.close();
});

test("packed SDK reports typed cross-project and wrong-room authorization errors", async ({
  page,
}) => {
  const { readFileSync } = await import("node:fs");
  const credentials = JSON.parse(
    readFileSync(
      `${process.env.FLOCK_DATA_DIR ?? ".dev/data"}/credentials.json`,
      "utf8",
    ),
  );
  const base = `http://127.0.0.1:${process.env.SERVER_PORT ?? 7880}`;
  const res = await fetch(base + "/v1/grants", {
    method: "POST",
    headers: {
      authorization: `Bearer ${credentials.projects.find((p: { id: string }) => p.id === "beta").secret}`,
    },
    body: JSON.stringify({ room: "private", subject: "mallory" }),
  });
  const { token } = await res.json();
  await page.goto(`http://127.0.0.1:${process.env.ENGINE_PAGE_PORT ?? 7894}`);
  for (const [project, room] of [
    ["alpha", "private"],
    ["beta", "wrong"],
  ]) {
    const error = await page.evaluate(
      async ({ token, project, room, url }) => {
        const call = (window as any).finch;
        await call.connect(url);
        try {
          await call.join({ token, project, room });
          return null;
        } catch (e) {
          return {
            name: (e as any).name,
            code: (e as any).code,
            message: (e as any).message,
          };
        }
      },
      { token, project, room, url: base.replace("http:", "ws:") + "/signal" },
    );
    expect(error).toMatchObject({
      name: "AuthorizationError",
      code: "scope_mismatch",
    });
    expect(error!.message).toContain("project/room");
  }
});
