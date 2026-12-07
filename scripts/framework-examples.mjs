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
// `npm pack` writes only its own archive, so the five can run at once.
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
// them concurrently. `yarn setup` already covers two-person; CI sets the flag so
// the same npm ci + vite build never runs twice.
const examples = [
  "examples/react-meeting",
  "examples/vue-meeting",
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
    // Only this checkout's packed tarballs can differ from the committed tree.
    const sdkTarballs = Object.entries(lock.packages ?? {}).filter(
      ([, entry]) =>
        entry.resolved?.startsWith("file:") &&
        entry.resolved.includes("/artifacts/finch-"),
    );
    const tarballAt = (entry) =>
      resolvePath(cwd, entry.resolved.slice("file:".length));
    try {
      if (
        process.env.CI_NODE_DEPS_CACHED === "1" &&
        existsSync(resolvePath(cwd, "node_modules"))
      ) {
        // Restored node_modules matches the committed tree, so re-extract only
        // this checkout's SDK tarballs instead of a full `npm ci`.
        await Promise.all(
          sdkTarballs.map(async ([relPath, entry]) => {
            const dest = resolvePath(cwd, relPath);
            await rm(dest, { recursive: true, force: true });
            await mkdir(dest, { recursive: true });
            await run("tar", [
              "-xzf",
              tarballAt(entry),
              "--strip-components=1",
              "-C",
              dest,
            ]);
          }),
        );
      } else {
        // Patch only the tarball integrity, then let `npm ci` verify the tree.
        await Promise.all(
          sdkTarballs.map(async ([, entry]) => {
            entry.integrity = await integrityOf(tarballAt(entry));
          }),
        );
        await writeFile(lockPath, JSON.stringify(lock, null, 2) + "\n");
        await run("npm", ["ci", "--no-audit", "--no-fund"], cwd);
      }
      await run("npm", ["run", "build"], cwd);
    } catch (error) {
      console.error(`Example setup failed: ${cwd}`);
      throw error;
    } finally {
      // The patched integrity describes this checkout only; restore the tree.
      await writeFile(lockPath, lockText);
    }
  }),
);
