import { mkdir } from "node:fs/promises";
import { runCommand, setupExample } from "./setup-example.mjs";

await mkdir("artifacts", { recursive: true });

await Promise.all(
  ["core", "react", "vue", "react-ui", "vue-ui"].map((name) =>
    runCommand("npm", [
      "pack",
      "./packages/" + name,
      "--pack-destination",
      "artifacts",
    ]),
  ),
);

const examples = [
  "examples/react-meeting",
  "examples/vue-meeting",
  ...(process.env.FLOCK_SKIP_TWO_PERSON_EXAMPLE === "1"
    ? []
    : ["examples/two-person"]),
];

const cached = process.env.CI_NODE_DEPS_CACHED === "1";

await Promise.all(examples.map((cwd) => setupExample(cwd, { cached })));
