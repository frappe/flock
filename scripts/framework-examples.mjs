import { execFile } from "node:child_process";

const run = (cmd, args, cwd = ".") =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, stdio: "inherit" }, (error) =>
      error ? reject(error) : resolve(),
    );
  });

// Every example consumes the shared tarballs, so pack them all first. Each
// `npm pack` writes only its own package archive, so the five can run at once.
await Promise.all(
  ["core", "react", "vue", "react-ui", "vue-ui"].map((name) =>
    run("npm", [
      "pack",
      "./packages/" + name,
      "--pack-destination",
      "artifacts",
    ]),
  ),
);

// Each example owns its node_modules and build output, so install and build
// them concurrently instead of serially extending the CI media setup.
const examples = [
  { cwd: "examples/react-meeting", packages: ["core", "react", "react-ui"] },
  { cwd: "examples/vue-meeting", packages: ["core", "vue", "vue-ui"] },
  // `yarn setup` already installs and builds examples/two-person; CI sets this
  // so the exact same npm ci + vite build never runs twice.
  ...(process.env.FLOCK_SKIP_TWO_PERSON_EXAMPLE === "1"
    ? []
    : [{ cwd: "examples/two-person", packages: ["core"] }]),
];

await Promise.all(
  examples.map(async ({ cwd, packages }) => {
    const tarballs = packages.map(
      (name) => `../../artifacts/finch-${name}-0.1.0.tgz`,
    );
    try {
      // npm install resolves the local tarball integrity into the lockfile and
      // installs the whole tree in one pass. The old follow-up `npm ci` only
      // re-ran that same locked install to verify it.
      await run(
        "npm",
        ["install", "--force", "--no-audit", "--no-fund", ...tarballs],
        cwd,
      );
      await run("npm", ["run", "build"], cwd);
    } catch (error) {
      console.error(`Example setup failed: ${cwd}`);
      throw error;
    }
  }),
);
