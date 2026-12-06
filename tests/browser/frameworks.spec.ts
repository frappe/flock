import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { gatewayOrigin, reactDemoOrigin, vueDemoOrigin } from "./stack-urls";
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
      await page.goto([reactDemoOrigin, vueDemoOrigin][i]);
      await page.locator("#room").fill(room);
      await page.locator("#subject").fill(i ? "vue" : "react");
      await page.locator("#join").click();
      await expect(page.getByLabel("Connection state")).toHaveText("joined");
      await page
        .getByRole("button", { name: "Microphone", exact: true })
        .click();
      await page.getByRole("button", { name: "Camera", exact: true }).click();
    }
    const stats = (page: (typeof pages)[0]) =>
      page.evaluate(async () => (window as any).finch.inboundStats());
    for (const page of pages) {
      await expect
        .poll(async () => {
          const rows = await stats(page);
          return ["audio", "video"].every((kind) =>
            rows.some((r: any) => r.kind === kind && r.bytesReceived > 0),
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
                r.kind === old.kind && r.bytesReceived > old.bytesReceived,
            ),
          );
        })
        .toBe(true);
      for (const name of ["Microphone", "Camera"]) {
        const button = page.getByRole("button", { name, exact: true });
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed", "false");
        await button.click();
        await expect(button).toHaveAttribute("aria-pressed", "true");
      }
      await page.getByRole("button", { name: "Refresh devices" }).click();
      await expect(
        page.getByLabel("Microphone device").locator("option"),
      ).not.toHaveCount(1);
      const chooser = page.getByLabel("Microphone device");
      await chooser.selectOption(
        (await chooser.locator("option").nth(1).getAttribute("value")) ?? "",
      );
      await expect(
        page.getByRole("button", { name: "Microphone", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
    }

    for (const [i, page] of pages.entries()) {
      const remote = pages[1 - i];
      const screen = page.getByRole("button", {
        name: "Screen share",
        exact: true,
      });
      await screen.click();
      await expect(screen).toHaveAttribute("aria-pressed", "true");
      await expect
        .poll(
          async () =>
            (await stats(remote)).filter(
              (r: any) => r.kind === "video" && r.bytesReceived > 0,
            ).length,
        )
        .toBe(2);
      await screen.click();
      await expect(screen).toHaveAttribute("aria-pressed", "false");
      await expect
        .poll(
          async () =>
            (await stats(remote)).filter((r: any) => r.kind === "video").length,
        )
        .toBe(1);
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
      "You were removed from the room.",
    );
    await expect(pages[1].getByRole("alert")).toHaveAttribute(
      "data-code",
      "removed",
    );
    await expect(pages[1].getByLabel("Connection state")).toHaveText("closed");
    await expect(pages[0].getByRole("article", { name: "vue" })).toHaveCount(0);
    await pages[0].getByRole("button", { name: "Leave", exact: true }).click();
    await expect(pages[0].getByLabel("Connection state")).toHaveText("closed");
  } finally {
    await context.close();
  }
});
