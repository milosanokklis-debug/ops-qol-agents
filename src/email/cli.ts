// `ops-pc email setup-client | login <label> | run [--print] | status`
import type { Io } from "../common/io.ts";
import { login, setupClient } from "./oauth.ts";
import { emailRun, emailStatus } from "./run.ts";
import { notPersonalLine, personalAgentsHere } from "../common/device.ts";

export async function emailCommand(args: string[], io: Io): Promise<number> {
  if (!personalAgentsHere(io.env)) {
    io.err(notPersonalLine(io.env, "email"));
    return 2;
  }
  const [cmd, ...rest] = args;
  if (cmd === "setup-client") {
    io.err("Paste the planner's Google client id, Enter, then the client secret, Enter, then Ctrl-D (input is not shown).");
    io.out(`Google client stored in ${setupClient(io.env, await io.stdin())}.`);
    return 0;
  }
  if (cmd === "login" && rest.length === 1) return login(rest[0], io);
  if (cmd === "run") return emailRun(rest, io);
  if (cmd === "status") return emailStatus(io);
  io.err("usage: ops-pc email setup-client | login <label> | run [--print] | status");
  return 2;
}
