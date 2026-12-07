import { existsSync, readFileSync } from "node:fs";

const source = "../two-person/backend.mjs";
export default {
  plugins: [{
    name: "standalone-demo-backend",
    apply: "build",
    buildStart() {
      if (!existsSync(source)) return;
      this.emitFile({ type: "asset", fileName: "demo-backend.mjs", source: readFileSync(source) });
    },
  }],
};
