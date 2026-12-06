import { defineConfig } from "@playwright/test";

// Keep the 7892/7893 defaults, but let a second checkout move the framework
// example backends when a sibling already owns those ports.
const reactDemoPort = process.env.REACT_DEMO_PORT ?? "7892";
const vueDemoPort = process.env.VUE_DEMO_PORT ?? "7893";

export default defineConfig({
  testDir: "tests/browser",
  timeout: 60000,
  // Shards run several files concurrently. Local runs keep two slots so the
  // media-heavy files do not starve each other; clean four-vCPU CI runners use
  // three. PLAYWRIGHT_WORKERS still overrides both.
  workers: Number(process.env.PLAYWRIGHT_WORKERS || (process.env.CI ? 3 : 2)),
  reporter: [["list"], ["./tests/browser/stack-reporter.ts"]],
  webServer: [
    {
      command: "node backend.mjs",
      cwd: "examples/react-meeting",
      // A DEMO_PORT override targets the two-person demo, not these examples.
      env: { DEMO_PORT: reactDemoPort },
      url: `http://127.0.0.1:${reactDemoPort}/config`,
      reuseExistingServer: false,
    },
    {
      command: "node backend.mjs",
      cwd: "examples/vue-meeting",
      env: { DEMO_PORT: vueDemoPort },
      url: `http://127.0.0.1:${vueDemoPort}/config`,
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
