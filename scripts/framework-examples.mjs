import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";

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
  "examples/react-meeting",
  "examples/vue-meeting",
  // `yarn setup` already installs and builds examples/two-person; CI sets this
  // so the exact same npm ci + vite build never runs twice.
  ...(process.env.FLOCK_SKIP_TWO_PERSON_EXAMPLE === "1"
    ? []
    : ["examples/two-person"]),
];

const integrityOf = async (path) =>
  "sha512-" +
  createHash("sha512").update(await readFile(path)).digest("base64");

await Promise.all(
  examples.map(async (cwd) => {
    const lockPath = `${cwd}/package-lock.json`;
    const lockText = await readFile(lockPath, "utf8");
    const lock = JSON.parse(lockText);
    try {
      const sdkTarballs = Object.entries(lock.packages ?? {}).filter(
        ([, entry]) =>
          entry.resolved?.startsWith("file:") &&
          entry.resolved.includes("/artifacts/finch-"),
      );
      if (
        process.env.CI_NODE_DEPS_CACHED === "1" &&
        existsSync(resolvePath(cwd, "node_modules"))
      ) {
        // The restored node_modules holds the committed tree; only this
        // checkout's packed SDK tarballs differ, so re-extract just those and
        // skip the full `npm ci` (and the lockfile patch it would need).
        await Promise.all(
          sdkTarballs.map(async ([relPath, entry]) => {
            const dest = resolvePath(cwd, relPath);
            const tarball = resolvePath(
              cwd,
              entry.resolved.slice("file:".length),
            );
            await rm(dest, { recursive: true, force: true });
            await mkdir(dest, { recursive: true });
            await run("tar", [
              "-xzf",
              tarball,
              "--strip-components=1",
              "-C",
              dest,
            ]);
          }),
        );
        await run("npm", ["run", "build"], cwd);
      } else {
        // Only this checkout's freshly packed tarballs differ from the committed
        // lockfile, so patch just their integrity instead of letting `npm install
        // --force` rewrite the whole lock, then let `npm ci` verify the pinned tree.
        await Promise.all(
          Object.values(lock.packages ?? {}).map(async (entry) => {
            if (
              !entry.resolved?.startsWith("file:") ||
              !entry.resolved.includes("/artifacts/finch-")
            ) {
              return;
            }
            entry.integrity = await integrityOf(
              resolvePath(cwd, entry.resolved.slice("file:".length)),
            );
          }),
        );
        await writeFile(lockPath, JSON.stringify(lock, null, 2) + "\n");
        await run("npm", ["ci", "--no-audit", "--no-fund"], cwd);
        await run("npm", ["run", "build"], cwd);
      }
    } catch (error) {
      console.error(`Example setup failed: ${cwd}`);
      throw error;
    } finally {
      // The patched integrity describes this checkout only; leave the lockfile
      // in the tree untouched so CI and `git status` stay clean.
      await writeFile(lockPath, lockText);
    }
  }),
);
