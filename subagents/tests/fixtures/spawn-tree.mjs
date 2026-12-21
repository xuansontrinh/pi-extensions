import { spawnDescendant } from "./descendant.mjs";

spawnDescendant(process.argv[2], { sameGroup: process.argv.includes("--same-group") });
setInterval(() => {}, 1000);
