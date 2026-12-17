// `ops-pc slides make --template <link> --data <folder> [--title <t>] [--slides <n>] [--dry-run]`
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import type { Io } from "../common/io.ts";
import { ConnectorsMissingError } from "../common/model.ts";
import { makeDeck } from "./run.ts";

const USAGE = "usage: ops-pc slides make --template <Google Slides link> --data <folder> [--title <name>] [--slides <3-30>] [--dry-run]";

export async function slidesCommand(args: string[], io: Io): Promise<number> {
  let v;
  try {
    ({ values: v } = parseArgs({
      args: args.slice(1),
      options: { template: { type: "string" }, data: { type: "string" }, title: { type: "string" }, slides: { type: "string" }, "dry-run": { type: "boolean" } },
    }));
  } catch {
    v = null;
  }
  const slides = v?.slides === undefined ? undefined : Number(v.slides);
  if (args[0] !== "make" || !v?.template || !v.data || (slides !== undefined && (!Number.isInteger(slides) || slides < 3 || slides > 30))) {
    io.err(USAGE);
    return 2;
  }
  try {
    return await makeDeck({ template: v.template, data: resolve(v.data), title: v.title, slides, dryRun: v["dry-run"] }, io);
  } catch (e) {
    if (!(e instanceof ConnectorsMissingError)) throw e;
    io.err(
      `ops-pc slides: ${e.message}. Sign in to Claude Code on this PC with your claude.ai account (run \`claude\`, then /login; ` +
        "a setup token alone does not load connectors), and connect Google Drive and Google Slides at https://claude.ai/customize/connectors.",
    );
    return 1;
  }
}
