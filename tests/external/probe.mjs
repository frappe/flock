import { chromium } from "playwright";
const [url, subject, room, seconds = "40", query = ""] = process.argv.slice(2);
const browser = await chromium.launch({
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
const page = await ctx.newPage();
await page.goto(url + query);
await page.locator("#subject").fill(subject);
await page.locator("#room").fill(room);
await page.locator("#join").click();
await page.locator("#status").filter({ hasText: "joined" }).waitFor({ timeout: 30000 });
await page.locator("#camera").click();
await page.locator("#mic").click();
console.log(`[${subject}] joined ${room}${query}`);
const end = Date.now() + Number(seconds) * 1000;
while (Date.now() < end) {
  await page.waitForTimeout(5000);
  const s = await page.evaluate(() => window.finch.inboundStats());
  console.log(`[${subject}] inbound`, JSON.stringify(s));
}
const pairs = await page.evaluate(() => window.finch.selectedCandidates());
for (const p of pairs)
  console.log(`[${subject}] ${p.direction}: local ${p.local.candidateType} ${p.local.protocol} ${p.local.address}:${p.local.port}${p.local.relayProtocol ? " relay=" + p.local.relayProtocol : ""} -> remote ${p.remote.candidateType} ${p.remote.address}:${p.remote.port}`);
await page.locator("#leave").click().catch(() => {});
await browser.close();
