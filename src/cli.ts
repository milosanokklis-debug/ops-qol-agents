// ops-pc command line. Commands are added per agent folder (canvas/, email/) and common/.
import { processIo, type Io } from "./common/io.ts";
import { deviceCommand } from "./common/device-cli.ts";
import { canvasCommand } from "./canvas/cli.ts";
import { emailCommand } from "./email/cli.ts";
import { timersCommand } from "./timers/timers.ts";
import { syncCommand } from "./timers/sync.ts";
import { scholarshipsCommand } from "./scholarships/run.ts";
import { conciergeCommand } from "./concierge/cli.ts";
import { speechCommand } from "./speech/speech.ts";
import { setupCommand } from "./setup/setup.ts";
import { slidesCommand } from "./slides/cli.ts";
import { migrateLegacy } from "./common/paths.ts";
import { connectionsCommand } from "./common/connections.ts";

const USAGE = `usage: ops-pc <agent> <command>
  setup --lane personal|work|hub [--user-only] [--port <n>] [--dry-run]   (the same as ./install.sh)
  device init [--force] [--lane personal|work|hub] | set <id> [--url <hub url>] | show
  canvas login [<label>] | probe [<label>] | run [--print] | status
  email setup-client | login <label> | run [--print] | status
  connections [--json] [--report]   (the Canvas and email accounts' sign-in state; --report sends it to the hub)
  scholarships run [--print] | status
  timers install [--print] | status
  sync   (every minute from ops-pc-sync.timer: settings, schedules and run-now from the website)
  concierge ask [--print] [--conversation <id>] <text> | serve | status | setup-token
  speech say [--print] <text> | engine <kokoro|elevenlabs> | setup-key | status
  slides make --template <Google Slides link> --data <folder> [--title <name>] [--slides <n>] [--dry-run]`;

export async function main(argv: string[], io: Io = processIo()): Promise<number> {
  if (argv.length === 0 || argv[0] === "help" || argv[0] === "--help") {
    io.out(USAGE);
    return 0;
  }
  const [agent, ...rest] = argv;
  try {
    if (!rest.includes("--dry-run")) for (const note of migrateLegacy(io.env)) io.err(`ops-pc: ${note}`);
    if (agent === "setup") return await setupCommand(rest, io);
    if (agent === "device") return await deviceCommand(rest, io);
    if (agent === "canvas") return await canvasCommand(rest, io);
    if (agent === "email") return await emailCommand(rest, io);
    if (agent === "connections") return await connectionsCommand(rest, io);
    if (agent === "scholarships") return await scholarshipsCommand(rest, io);
    if (agent === "timers") return await timersCommand(rest, io);
    if (agent === "sync") return await syncCommand(io);
    if (agent === "concierge") return await conciergeCommand(rest, io);
    if (agent === "speech") return await speechCommand(rest, io);
    if (agent === "slides") return await slidesCommand(rest, io);
  } catch (e) {
    io.err(`ops-pc ${agent}: ${(e as Error).message}`);
    return 1;
  }
  io.err(USAGE);
  return 2;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
