import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { gatewayOrigin } from "./stack-urls";
test("packed React and Vue clients exchange RTP, toggle media and show moderation removal", async ({
  browser,
}) => {
  const context = await browser.newContext({
    permissions: ["camera", "microphone"],
  });
  try {
    const pages = [await context.newPage(), await context.newPage()];
    const room = "framework-" + randomUUID();
    for (const [i, page] of pages.entries()) {
      await page.goto("http://127.0.0.1:" + (7892 + i));
      await page.locator("#room").fill(room);
      await page.locator("#subject").fill(i ? "vue" : "react");
      await page.locator("#join").click();
      await expect(page.locator("[data-finch-meeting=joined]")).toBeVisible();
      await page.getByRole("button", { name: "Unmute", exact: true }).click();
      await page.getByRole("button", { name: "Start video", exact: true }).click();
    }
    const stats = (page: (typeof pages)[0]) =>
      page.evaluate(async () => (window as any).call.diagnostics.inboundStats());
    for (const page of pages) {
      await expect
        .poll(async () => {
          const rows = await stats(page);
          return ["mic", "camera"].every((source) =>
            rows.some((r: any) => r.source === source && r.bytesReceived > 0),
          );
        })
        .toBe(true);
      const before = await stats(page);
      await expect
        .poll(async () => {
          const rows = await stats(page);
          return before.every((old: any) =>
            rows.some(
              (r: any) =>
                r.source === old.source && r.bytesReceived > old.bytesReceived,
            ),
          );
        })
        .toBe(true);
      for (const [off, on] of [["Mute", "Unmute"], ["Stop video", "Start video"]]) {
        await page.getByRole("button", { name: off, exact: true }).click();
        await page.getByRole("button", { name: on, exact: true }).click();
        await expect(page.getByRole("button", { name: off, exact: true })).toBeVisible();
      }
      await page.getByRole("button", { name: "Devices", exact: true }).click();
      const chooser = page.getByLabel("Microphone");
      await expect(chooser.locator("option")).not.toHaveCount(1);
      await chooser.selectOption(
        (await chooser.locator("option").nth(1).getAttribute("value")) ?? "",
      );
      await expect(page.getByRole("button", { name: "Mute", exact: true })).toBeVisible();
    }

    for (const [i, page] of pages.entries()) {
      const remote = pages[1 - i];
      const shared = async () =>
        (await stats(remote)).some((r: any) => r.source === "screen" && r.framesDecoded > 0);
      await page.getByRole("button", { name: "Share screen", exact: true }).click();
      await expect(remote.getByRole("article", { name: `Screen: ${i ? "vue" : "react"}` })).toBeVisible();
      await expect.poll(shared).toBe(true);
      await page.getByRole("button", { name: "Stop sharing", exact: true }).click();
      await expect(remote.getByRole("article", { name: /^Screen/ })).toHaveCount(0);
    }
    const secret = JSON.parse(
      readFileSync(".dev/data/backend-alpha.json", "utf8"),
    ).secret;
    const result = await fetch(gatewayOrigin + "/v1/moderation", {
      method: "POST",
      headers: { authorization: "Bearer " + secret },
      body: JSON.stringify({
        room,
        subject: "vue",
        kind: "remove_participant",
        operation_id: randomUUID(),
      }),
    });
    expect(result.ok).toBe(true);
    await expect(pages[1].getByRole("alert")).toHaveText(
      "You were removed from the call.",
    );
    await expect(pages[1].locator("[data-finch-notice=removed]")).toBeVisible();
    await expect(pages[1].locator("[data-finch-meeting=ended]")).toBeVisible();
    await expect(pages[0].getByRole("article", { name: "vue" })).toHaveCount(0);
    await pages[0].getByRole("button", { name: "Leave", exact: true }).click();
    await expect(pages[0].locator("[data-finch-meeting=ended]")).toBeVisible();
  } finally {
    await context.close();
  }
});
