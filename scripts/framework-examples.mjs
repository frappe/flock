import { execFile, execFileSync } from "node:child_process";

const run = (cmd, args, cwd = ".") =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, stdio: "inherit" }, (error) =>
      error ? reject(error) : resolve(),
    );
  });

// Every example consumes the shared tarballs, so pack them all first.
for (const name of ["core", "react", "vue", "react-ui", "vue-ui"])
  execFileSync(
    "npm",
    ["pack", "./packages/" + name, "--pack-destination", "artifacts"],
    { stdio: "inherit" },
  );

// Each example owns its node_modules and build output, so install and build
// them concurrently instead of serially extending the CI media setup.
const examples = [
  { cwd: "examples/react-meeting", clean: true, packages: ["core", "react", "react-ui"] },
  { cwd: "examples/vue-meeting", clean: true, packages: ["core", "vue", "vue-ui"] },
  { cwd: "examples/two-person", clean: false, packages: ["core"] },
];

await Promise.all(
  examples.map(async ({ cwd, clean, packages }) => {
    const tarballs = packages.map(
      (name) => `../../artifacts/finch-${name}-0.1.0.tgz`,
    );
    try {
      await run("npm", ["install", "--force", ...tarballs], cwd);
      if (clean) await run("npm", ["ci"], cwd);
      await run("npm", ["run", "build"], cwd);
    } catch (error) {
      console.error(`Example setup failed: ${cwd}`);
      throw error;
    }
  }),
);
