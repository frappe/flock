import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, resolve as resolvePath } from "node:path";

export const runCommand = (cmd, args, cwd = ".") =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, stdio: "inherit" }, (error) =>
      error ? reject(error) : resolve(),
    );
  });

const integrityOf = async (path) =>
  "sha512-" +
  createHash("sha512").update(await readFile(path)).digest("base64");

export async function setupExample(cwd, { cached = false } = {}) {
  const lock = JSON.parse(await readFile(`${cwd}/package-lock.json`, "utf8"));
  const sdkTarballs = Object.entries(lock.packages ?? {}).filter(
    ([, entry]) =>
      entry.resolved?.startsWith("file:") &&
      entry.resolved.includes("/artifacts/frappe-finch"),
  );
  const tarballAt = (entry) =>
    resolvePath(cwd, entry.resolved.slice("file:".length));

  if (cached && existsSync(resolvePath(cwd, "node_modules"))) {
    await Promise.all(
      sdkTarballs.map(async ([relPath, entry]) => {
        const dest = resolvePath(cwd, relPath);
        await rm(dest, { recursive: true, force: true });
        await mkdir(dest, { recursive: true });
        await runCommand("tar", [
          "-xzf",
          tarballAt(entry),
          "--strip-components=1",
          "-C",
          dest,
        ]);
      }),
    );
    await runCommand("npm", ["run", "build"], cwd);
    return;
  }

  const stage = resolvePath(".dev", `example-stage-${basename(cwd)}`);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  try {
    await Promise.all(
      sdkTarballs.map(async ([, entry]) => {
        entry.integrity = await integrityOf(tarballAt(entry));
      }),
    );
    await copyFile(resolvePath(cwd, "package.json"), resolvePath(stage, "package.json"));
    await writeFile(
      resolvePath(stage, "package-lock.json"),
      JSON.stringify(lock, null, 2) + "\n",
    );
    await runCommand("npm", ["ci", "--no-audit", "--no-fund"], stage);
    const destModules = resolvePath(cwd, "node_modules");
    await rm(destModules, { recursive: true, force: true });
    await rename(resolvePath(stage, "node_modules"), destModules);
  } catch (error) {
    console.error(`Example setup failed: ${cwd}`);
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  await runCommand("npm", ["run", "build"], cwd);
}

if (import.meta.main) await setupExample("examples/two-person");
