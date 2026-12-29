import { once } from "node:events";
import { withCommandParent } from "./offline-command-parent.mjs";

const [cwd, agentDir, command] = process.argv.slice(2);
await withCommandParent(cwd, agentDir, async (_lifecycle, call) => {
  await call({ command });
  const disconnected = once(process, "disconnect");
  process.send("log written");
  await disconnected;
});
