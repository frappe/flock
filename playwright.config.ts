import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/browser",
  timeout: 60000,
  // Shards run several files concurrently. Keep two slots on local machines and
  // on four-vCPU CI runners: a third worker oversubscribes the CPU and makes the
  // strict media-budget specs flake. PLAYWRIGHT_WORKERS still overrides both.
  workers: Number(process.env.PLAYWRIGHT_WORKERS || 2),
  reporter: [["list"], ["./tests/browser/stack-reporter.ts"]],
  webServer: [
    {
      command: "node backend.mjs",
      cwd: "examples/react-meeting",
      // A DEMO_PORT override targets the two-person demo, not these examples.
      env: { DEMO_PORT: "7892" },
      url: "http://127.0.0.1:7892/config",
      reuseExistingServer: false,
    },
    {
      command: "node backend.mjs",
      cwd: "examples/vue-meeting",
      env: { DEMO_PORT: "7893" },
      url: "http://127.0.0.1:7893/config",
      reuseExistingServer: false,
    },
  ],
  use: {
    browserName: "chromium",
    headless: true,
    launchOptions: {
      args: [
        ...(process.env.TEST_UNTRUSTED_TURN_TLS === "1"
          ? ["--ignore-certificate-errors"]
          : []),
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
        "--auto-select-desktop-capture-source=Entire screen",
        // Keep background call participants at full cadence in the one
        // Playwright-managed browser instead of launching an extra Chromium.
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    },
  },
});
