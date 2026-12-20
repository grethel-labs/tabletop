// The control command (design I1, C2): `node dist/ctl.js status|unload-all`. It asks the running
// portal over <TABLETOP_DATA_DIR>/portal/ctl.sock and prints one line in OpsTend's panel
// envelope: {"format":1,"data":…}, or {"format":1,"error":"…"} and exit 1. It reads no other
// setting and does not depend on the working directory: OpsTend runs it in a one-off container
// beside the service, with the service's volumes and UID.
import { type Answer, ask, controlPath, isCommand } from "./control.ts";

const [command, ...rest] = process.argv.slice(2);
const dataDir = process.env.TABLETOP_DATA_DIR?.trim() || "/data";

const answer: Answer =
  isCommand(command) && rest.length === 0 ? await ask(controlPath(dataDir), command) : { error: "unknown command; use status or unload-all" };

process.stdout.write(`${JSON.stringify({ format: 1, ...answer })}\n`);
process.exitCode = "error" in answer ? 1 : 0;
