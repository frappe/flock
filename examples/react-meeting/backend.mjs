import { existsSync } from "node:fs";

const source = new URL("../two-person/backend.mjs", import.meta.url);
const { startDemoBackend } = await import(existsSync(source) ? source : "./dist/demo-backend.mjs");
startDemoBackend(7892, "REACT_DEMO_PORT");
