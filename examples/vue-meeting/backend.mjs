import { existsSync } from "node:fs";

const source = new URL("../two-person/backend.mjs", import.meta.url);
const { startDemoBackend } = await import(existsSync(source) ? source : "./dist/demo-backend.mjs");
startDemoBackend(7893, "VUE_DEMO_PORT");
