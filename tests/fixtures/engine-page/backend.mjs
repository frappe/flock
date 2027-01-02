import { cpSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "esbuild";

const source = import.meta.dirname, root = resolve(source, "../../.."), site = resolve(root, ".dev/engine-page");
rmSync(site, { recursive: true, force: true });
mkdirSync(site, { recursive: true });
await build({
  entryPoints: [resolve(source, "main.ts")],
  outdir: resolve(site, "dist/assets"),
  bundle: true,
  splitting: true,
  format: "esm",
  target: "es2022",
});
cpSync(resolve(source, "index.html"), resolve(site, "dist/index.html"));
process.chdir(site);
const { startDemoBackend } = await import("../../../examples/two-person/backend.mjs");
startDemoBackend(7894, "ENGINE_PAGE_PORT");
