import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnDescendant } from "./descendant.mjs";

const [dir, ...modes] = process.argv.slice(2);
const mixed = modes.includes("--mixed-groups");
spawnDescendant(dir, { sameGroup: mixed || modes.includes("--same-group") });
if (mixed) {
  const detached = join(dir, "detached");
  mkdirSync(detached);
  spawnDescendant(detached);
}
setInterval(() => {}, 1000);
