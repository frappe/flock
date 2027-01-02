import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { InboundStats } from "../../packages/core/src/call/index.js";

type PeerState = { videoCount: number; live: boolean; videoWidth: number; videoHeight: number; camera?: InboundStats; audio?: InboundStats };

const CSS = "body{min-height:3600px}[data-finch-meeting] [data-finch-grid]{grid-template-columns:200px 880px;align-items:start}[data-finch-tile].test-small{width:220px;max-width:220px}";

async function joinAndPublish(page: Page, url: string, room: string, subject: string) {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(url);
  await page.addStyleTag({ content: CSS });
  await page.locator("#room").fill(room);
  await page.locator("#subject").fill(subject);
  await page.locator("#join").click();
  await expect(page.locator("[data-finch-meeting=joined]")).toBeVisible();
  for (const [off, on] of [["Unmute", "Mute"], ["Start video", "Stop video"]]) {
    await page.getByRole("button", { name: off, exact: true }).click();
    await expect(page.getByRole("button", { name: on, exact: true })).toBeVisible();
  }
}

async function readState(page: Page, subject: string): Promise<PeerState | null> {
  return page.evaluate(async (target) => {
    const { call } = window;
    const peer = call.snapshot.participants.find((p) => !p.isLocal && p.userId === target);
    if (!peer?.camera.enabled) return null;
    const stats = (await call.diagnostics.inboundStats()).filter((row) => row.participantId === peer.id);
    const videos = [...document.querySelectorAll<HTMLVideoElement>(`article[aria-label="${target}"] video`)];
    return {
      videoCount: videos.length, live: videos[0]?.srcObject != null, videoWidth: videos[0]?.videoWidth ?? 0, videoHeight: videos[0]?.videoHeight ?? 0,
      camera: stats.find((row) => row.source === "camera"), audio: stats.find((row) => row.source === "mic"),
    };
  }, subject);
}

async function pollState(page: Page, subject: string, check: (s: PeerState) => boolean, timeout = 20000) {
  await expect.poll(async () => { const s = await readState(page, subject); return Boolean(s && check(s)); }, { timeout }).toBe(true);
  return (await readState(page, subject))!;
}

async function verifyAdaptive(page: Page, subject: string) {
  await pollState(page, subject, (s) => s.videoHeight === 720 && (s.camera?.framesDecoded ?? 0) > 0 && (s.audio?.bytesReceived ?? 0) > 0);
  await page.evaluate((t) => document.querySelector(`article[aria-label="${t}"]`)?.classList.add("test-small"), subject);
  const low = await pollState(page, subject, (s) => s.videoWidth === 320 && s.videoHeight === 180);
  await pollState(page, subject, (s) => (s.camera?.framesDecoded ?? 0) > (low.camera?.framesDecoded ?? 0), 10000);

  await page.evaluate(() => window.scrollTo(0, 2000));
  const paused = await pollState(page, subject, (s) => s.videoCount === 1 && !s.live && !s.camera && !!s.audio, 15000);
  await pollState(page, subject, (s) => !s.camera && (s.audio?.bytesReceived ?? 0) > (paused.audio?.bytesReceived ?? 0) && (s.audio?.packetsReceived ?? 0) > (paused.audio?.packetsReceived ?? 0), 10000);

  await page.evaluate(() => window.scrollTo(0, 0));
  const resumed = await pollState(page, subject, (s) => s.live && s.videoHeight === 180 && (s.camera?.framesDecoded ?? 0) > 0);
  await pollState(page, subject, (s) => (s.camera?.framesDecoded ?? 0) > (resumed.camera?.framesDecoded ?? 0), 10000);

  await page.evaluate((t) => document.querySelector(`article[aria-label="${t}"]`)?.classList.remove("test-small"), subject);
  await expect.poll(() => page.evaluate(async () => {
    const { call } = window;
    return JSON.parse(await call.diagnostics.createReport()).selection?.layers[0]?.spatial;
  })).toBe(2);
  await pollState(page, subject, (s) => s.videoHeight > 180 && (s.camera?.framesDecoded ?? 0) > (resumed.camera?.framesDecoded ?? 0));
}

test("bundled React and Vue Meeting adapt layers on resize, pause offscreen video while keeping audio, and resume on scroll", async ({ browser }) => {
  test.setTimeout(90000);
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  try {
    const [reactPage, vuePage] = [await context.newPage(), await context.newPage()];
    const errors: string[] = [];
    reactPage.on("pageerror", (e) => errors.push(`react: ${e.message}`));
    vuePage.on("pageerror", (e) => errors.push(`vue: ${e.message}`));
    const room = `adaptive-gallery-${randomUUID()}`;
    await joinAndPublish(reactPage, "http://127.0.0.1:7892", room, "react");
    await joinAndPublish(vuePage, "http://127.0.0.1:7893", room, "vue");
    await verifyAdaptive(reactPage, "vue");
    await verifyAdaptive(vuePage, "react");
    for (const page of [reactPage, vuePage]) {
      await expect(page.getByRole("alert")).toHaveCount(0);
      await page.getByRole("button", { name: "Leave", exact: true }).click();
      await expect(page.locator("[data-finch-meeting=ended]")).toBeVisible();
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
