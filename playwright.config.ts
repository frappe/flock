import { defineConfig } from "@playwright/test";

const heavySpecs = [
  "group-calls-large",
  "guests-lobby",
  "seamless-renewal",
  "daily-features",
  "group-join",
  "sharded-media",
].map((name) => `**/${name}.spec.ts`);

export default defineConfig({
  testDir: "tests/browser",
  timeout: 60000,
  workers: Number(process.env.PLAYWRIGHT_WORKERS || 2),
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
    { name: "heavy", testMatch: heavySpecs, workers: 1 },
    { name: "light", testIgnore: heavySpecs },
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
