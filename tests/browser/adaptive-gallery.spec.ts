import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

interface StatRow { producerId: string; kind: string; packetsReceived: number; framesDecoded?: number; bytesReceived: number; }
interface FinchSession {
  createProblemReport(): Promise<string>;
  inboundStats(): Promise<StatRow[]>;
  getSnapshot(): {
    participants: readonly { connection: string; subject: string; local?: boolean }[];
    publications: readonly { id: string; connection?: string; kind: "audio" | "video"; source?: string }[];
  };
}
type PeerState = { videoCount: number; videoWidth: number; videoHeight: number; camera: StatRow | null; audio: StatRow | null };

const CSS = "body{min-height:3600px}.finch-meeting .finch-grid{grid-template-columns:200px 880px;align-items:start}.finch-meeting .finch-tile.test-small{width:220px;max-width:220px}";

async function joinAndPublish(page: Page, url: string, room: string, subject: string) {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(url);
  await page.addStyleTag({ content: CSS });
  await page.locator("#room").fill(room);
  await page.locator("#subject").fill(subject);
  await page.locator("#join").click();
  await expect(page.getByLabel("Connection state")).toHaveText("joined");
  for (const name of ["Microphone", "Camera"]) {
    const btn = page.getByRole("button", { name, exact: true });
    await btn.click();
    await expect(btn).toHaveAttribute("aria-pressed", "true");
  }
}

async function readState(page: Page, subject: string): Promise<PeerState | null> {
  return page.evaluate(async (target) => {
    const finch = (window as { finch?: FinchSession }).finch;
    const snap = finch?.getSnapshot();
    const peer = snap?.participants.find((p) => !p.local && p.subject === target);
    const cam = peer && snap?.publications.find((p) => p.connection === peer.connection && p.kind === "video" && p.source !== "screen");
    const aud = peer && snap?.publications.find((p) => p.connection === peer.connection && p.kind === "audio");
    if (!finch || !cam || !aud) return null;
    const stats = await finch.inboundStats();
    const videos = [...document.querySelectorAll<HTMLVideoElement>(`article.finch-tile[aria-label="${target}"] video[aria-label="Video"]`)];
    return {
      videoCount: videos.length, videoWidth: videos[0]?.videoWidth ?? 0, videoHeight: videos[0]?.videoHeight ?? 0,
      camera: stats.find((s) => s.producerId === cam.id) ?? null, audio: stats.find((s) => s.producerId === aud.id) ?? null,
    };
  }, subject);
}

async function pollState(page: Page, subject: string, check: (s: PeerState) => boolean, timeout = 20000) {
  await expect.poll(async () => { const s = await readState(page, subject); return Boolean(s && check(s)); }, { timeout }).toBe(true);
  return (await readState(page, subject))!;
}

async function verifyAdaptive(page: Page, subject: string) {
  await pollState(page, subject, (s) => s.videoHeight === 720 && (s.camera?.framesDecoded ?? 0) > 0 && (s.audio?.bytesReceived ?? 0) > 0);
  await page.evaluate((t) => document.querySelector(`article.finch-tile[aria-label="${t}"]`)?.classList.add("test-small"), subject);
  const low = await pollState(page, subject, (s) => s.videoWidth === 320 && s.videoHeight === 180);
  await pollState(page, subject, (s) => (s.camera?.framesDecoded ?? 0) > (low.camera?.framesDecoded ?? 0), 10000);

  await page.evaluate(() => window.scrollTo(0, 2000));
  const paused = await pollState(page, subject, (s) => s.videoCount === 0 && s.camera === null && s.audio !== null, 15000);
  await pollState(page, subject, (s) => s.camera === null && (s.audio?.bytesReceived ?? 0) > (paused.audio?.bytesReceived ?? 0) && (s.audio?.packetsReceived ?? 0) > (paused.audio?.packetsReceived ?? 0), 10000);

  await page.evaluate(() => window.scrollTo(0, 0));
  const resumed = await pollState(page, subject, (s) => s.videoCount === 1 && s.videoHeight === 180 && (s.camera?.framesDecoded ?? 0) > 0);
  await pollState(page, subject, (s) => (s.camera?.framesDecoded ?? 0) > (resumed.camera?.framesDecoded ?? 0), 10000);

  await page.evaluate((t) => document.querySelector(`article.finch-tile[aria-label="${t}"]`)?.classList.remove("test-small"), subject);
  await expect.poll(() => page.evaluate(async () => {
    const session = (window as { finch?: FinchSession }).finch!;
    return JSON.parse(await session.createProblemReport()).selection?.layers[0]?.spatial;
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
      await expect(page.getByLabel("Connection state")).toHaveText("closed");
    }
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
