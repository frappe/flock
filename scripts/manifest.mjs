import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const sha = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const files = [];
function walk(path) {
  for (const e of readdirSync(path, { withFileTypes: true })) {
    if (["node_modules", "dist", "__pycache__", ".pytest_cache"].includes(e.name)) continue;
    const p = `${path}/${e.name}`;
    if (e.isDirectory()) walk(p);
    else files.push(p);
  }
}
for (const dir of ["packages", "examples", "tests", "apps"]) walk(dir);
files.push(
  "scripts/dev.sh", "scripts/control-bench.sh", "scripts/control-requirements.lock",
  "scripts/check-ports.mjs", "scripts/build-coturn.sh", "scripts/turn-sources.json", "scripts/configure-turn.mjs", "scripts/turn-config.mjs", "scripts/turn-session-supervisor.py", "scripts/probe-turn.py",
  "scripts/install.sh", "scripts/setup-example.mjs", "scripts/fetch-mediasoup.sh", "scripts/verify-mediasoup-bindings.cjs", "scripts/mediasoup-release.json",
  "scripts/check-stack.sh", "scripts/check-stack.mjs", "scripts/quarantine-checkpoint.py",
  "scripts/manifest.mjs", "scripts/central-local.sh", "scripts/central-local-seed.py", "scripts/central-local-flow.py",
  ".node-version",
  "README.md", "GLOSSARY.md", "scripts/framework-examples.mjs",
  "package.json",
  "yarn.lock",
  "tsconfig.json",
  "playwright.config.ts",
);
const trackedDocs = execFileSync("git", ["ls-files", "-z", "docs"], { encoding: "utf8" });
files.push(...trackedDocs.split("\0").filter(Boolean));

const dependencies = {};
for (const name of [
  "mediasoup",
  "mediasoup-client",
  "ws",
  "typescript",
  "tsx",
  "@playwright/test",
  "react", "react-dom", "vue", "@vue/server-renderer",
]) {
  const p = JSON.parse(readFileSync(`node_modules/${name}/package.json`));
  dependencies[name] = { version: p.version, license: p.license };
}
const vite = JSON.parse(
  readFileSync("examples/two-person/node_modules/vite/package.json"),
);
dependencies.vite = { version: vite.version, license: vite.license };
const mediasoupRelease = JSON.parse(readFileSync("scripts/mediasoup-release.json"));
const workerPath = "node_modules/mediasoup/worker/out/Release/mediasoup-worker";
const workerSha256 = sha(workerPath);
if (workerSha256 !== mediasoupRelease.worker.sha256) {
  throw new Error("The installed mediasoup worker does not match its build pin");
}
const coturnBinary = ".dev/turn/bin/turnserver";
const nativeSources = JSON.parse(readFileSync("scripts/turn-sources.json"));
const coturnPin = nativeSources.find(source => source.name === "coturn");
const coturn = existsSync(coturnBinary) &&
  execFileSync(coturnBinary, ["--version"], { encoding: "utf8" }).trim() === coturnPin.version
  ? { version: coturnPin.version, sha256: sha(coturnBinary), patches: [] }
  : undefined;
const manifest = {
  release: "0.1.0-phase-d-frameworks",
  productionReady: false,
  suiteReference: {
    revision: "39940b786092554e9632c1391d1e0636c0ef77d8",
    access: "read-only",
  },
  sourceBase: execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  sourceSnapshot: Object.fromEntries(files.sort().map((f) => [f, sha(f)])),
  control: { frappe: "17.0.0-dev", revision: "1bb71e74436a8837b861082cd1b0a6e2901b496d", mariadb: "11.8.6", protocol: 1, schema: 1 },
  centralLocal: {
    repository: "https://github.com/frappe/central.git",
    branch: "develop",
    revision: "5b6565674df798e1f509d9a14c79ad30fc94f3fe",
    sourceModified: false,
    site: "central.flock.localhost",
    databasePort: 3320,
    webPort: 8021,
    atlasClients: {
      proxy: "abdde5b62bc8ebecbf38c9aa96a72a848c832fc4",
      wireguardGateway: "74a8796c4cd71ba89aa350d7acbdda190e038bb3",
    },
  },
  runtime: {
    node: process.version,
    yarn: "1.22.22",
    platform: process.platform,
    arch: process.arch,
    nativeBuild: {
      python: "3.14.7 (private uv environment)",
      compiler: "Zig 0.14.1 C/C++ wrappers",
      invoke: "3.0.3",
      meson: "1.9.1",
      ninja: "1.10.2.4",
    },
    browser: {
      playwright: "1.58.2",
      chromium: "145.0.7632.6",
      artifactPlatform: "ubuntu24.04-x64",
      host: "Ubuntu 26.04 x64",
    },
  },
  schema: 1,
  protocol: {
    major: 1,
    minor: 0,
    testedPairs: ["core 0.1.0 / server 0.1.0"],
    requiredCapabilities: ["direct-udp", "audio-opus", "video-vp8", "turn-rest", "forced-relay"],
    predecessor: null,
  },
  frameworkQualification: { react: "19.3.1", vue: "3.5.45", consumers: ["examples/react-meeting", "examples/vue-meeting"], media: "local direct UDP; synthetic audio/video/screen; Chromium only", ssr: "installed tarballs; production guarded effects plus development rendering", predecessor: null, fullMeetParity: false },
  clientPackages: Object.fromEntries(["core","react","vue","react-ui","vue-ui"].map(name=>["@finch/"+name,{version:"0.1.0",path:"artifacts/finch-"+name+"-0.1.0.tgz",sha256:sha("artifacts/finch-"+name+"-0.1.0.tgz")} ])),
  dependencies,
  nativeSources,
  artifacts: coturn
    ? {
        coturn,
        sdk: {
          path: "artifacts/finch-core-0.1.0.tgz",
          sha256: sha("artifacts/finch-core-0.1.0.tgz"),
        },
        worker: {
          version: mediasoupRelease.version,
          license: "ISC",
          release: mediasoupRelease,
          source: "release",
          sha256: workerSha256,
        },
      }
    : {
        sdk: {
          path: "artifacts/finch-core-0.1.0.tgz",
          sha256: sha("artifacts/finch-core-0.1.0.tgz"),
        },
        worker: {
          version: mediasoupRelease.version,
          license: "ISC",
          release: mediasoupRelease,
          source: "release",
          sha256: workerSha256,
        },
      },
  limits: [
    "development only; real external media qualification pending",
    "no Datum, real Atlas fencing, E2EE or production qualification",
  ],
};
writeFileSync(
  "artifacts/manifest.json",
  JSON.stringify(manifest, null, 2) + "\n",
);
console.log(
  "artifacts/manifest.json: exact source snapshot, dependency licenses and artifact SHA256 recorded",
);
