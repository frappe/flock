import { defineConfig } from "@playwright/test";
import testSeconds from "./scripts/test-seconds.json" with { type: "json" };

const waitingSpecs = Object.keys(testSeconds.browserWaiting).map(
  (name) => `**/${name}`,
);
const activeWorkers = Number(process.env.PLAYWRIGHT_WORKERS || 2);

export default defineConfig({
  testDir: "tests/browser",
  timeout: 60000,
  workers: activeWorkers + 1,
  reporter: [["list"], ["./tests/browser/stack-reporter.ts"]],
  webServer: [
    {
      command: "node backend.mjs",
      cwd: "examples/react-meeting",
      url: "http://127.0.0.1:7892/config",
      reuseExistingServer: false,
    },
    {
      command: "node backend.mjs",
      cwd: "examples/vue-meeting",
      url: "http://127.0.0.1:7893/config",
      reuseExistingServer: false,
    },
  ],
  projects: [
    { name: "active", testIgnore: waitingSpecs, workers: activeWorkers },
    { name: "waiting", testMatch: waitingSpecs, workers: 1 },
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
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    },
  },
});
