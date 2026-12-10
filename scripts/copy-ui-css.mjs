import { copyFileSync } from "node:fs";
for (const framework of ["react", "vue"])
  copyFileSync(
    "packages/" + framework + "/src/style.css",
    "packages/" + framework + "/dist/style.css",
  );
