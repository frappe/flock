import { defineConfig } from "@playwright/test";

// Keep the 7892/7893 defaults, but let a second checkout move the framework
// example backends when a sibling already owns those ports.
const reactDemoPort = process.env.REACT_DEMO_PORT ?? "7892";
const vueDemoPort = process.env.VUE_DEMO_PORT ?? "7893";

// All three browser shards include specs that navigate to the React or Vue
// example backends (group-calls, guests-lobby, daily-features, frameworks, etc.).
const frameworksServers = [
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
];

export default defineConfig({
  testDir: "tests/browser",
  timeout: 60000,
  // Shards run several files concurrently. Keep two slots on local machines and
  // on four-vCPU CI runners: a third worker oversubscribes the CPU and makes the
  // strict media-budget specs flake. PLAYWRIGHT_WORKERS still overrides both.
  workers: Number(process.env.PLAYWRIGHT_WORKERS || 2),
  reporter: [["list"], ["./tests/browser/stack-reporter.ts"]],
  webServer:
    process.env.PLAYWRIGHT_FRAMEWORKS_SERVERS === "0" ? [] : frameworksServers,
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
