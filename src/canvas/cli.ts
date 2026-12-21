// `ops-pc canvas login [<label>] [--request <id> [--timeout-min <n>]] | probe [<label>] | run | status`
import type { Io } from "../common/io.ts";
import { launchProfile, openReader, saveSession, shape, SIGN_IN_FORM, type CollectedJson, type ReadOnlyPage } from "./browser.ts";
import { isSignInPage, SignInError } from "./signin.ts";
import { canvasSettings, DEFAULT_LABEL, saveCanvasAccount } from "./settings.ts";
import { canvasRun, canvasStatus } from "./run.ts";
import { loadSettings } from "../common/agent-settings.ts";
import { sendConnections } from "../common/connections.ts";
import { signedFetch } from "../common/report.ts";
import { notPersonalLine, personalAgentsHere } from "../common/device.ts";

export async function canvasCommand(args: string[], io: Io): Promise<number> {
  if (!personalAgentsHere(io.env)) {
    io.err(notPersonalLine(io.env, "canvas"));
    return 2;
  }
  const [cmd, arg] = args;
  const label = (cmd === "login" || cmd === "probe") && arg && !arg.startsWith("--") ? arg : DEFAULT_LABEL;
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] ?? "" : undefined);
  const request = cmd === "login" ? flag("--request") : undefined;
  const timeoutMin = Number(flag("--timeout-min") ?? 10);
  if (request !== undefined && (!request || !(timeoutMin > 0))) {
    io.err("usage: ops-pc canvas login [<label>] [--request <id> [--timeout-min <minutes above 0>]]");
    return 2;
  }
  let s: ReturnType<typeof canvasSettings>;
  try {
    s = canvasSettings(io.env, label, (await loadSettings("canvas", io, false)).settings.canvas_url);
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  const again = label === DEFAULT_LABEL ? "" : ` ${label}`;
  if (cmd === "login") {
    // The owner signs in by hand in a headed window. Nothing is blocked here: signing in needs a POST.
    io.out(`Opening Chrome with the Canvas profile of ${label} (${s.profileDir}).`);
    io.out(`Sign in to ${s.canvasUrl}, then close the window.`);
    let ctx: Awaited<ReturnType<typeof launchProfile>> | undefined;
    let page: Awaited<ReturnType<NonNullable<typeof ctx>["newPage"]>>;
    try {
      ctx = await launchProfile({ ...s, headless: io.env.OPS_PC_LOGIN_HEADLESS === "1" });
      page = ctx.pages()[0] ?? (await ctx.newPage());
      await page.goto(s.canvasUrl);
    } catch (e) {
      await ctx?.close().catch(() => undefined);
      if (request === undefined) throw e;
      io.err(`canvas login: ${ctx ? "Canvas did not load" : "Chrome did not start"} (${(e as Error).message.split("\n")[0]})`);
      await reportLogin(io, request, ctx ? "could not load Canvas on this PC" : "could not open Chrome on this PC", false);
      return 1;
    }
    // Chrome drops Canvas's session cookies when it closes, so save them while the owner is signed in.
    let saved = 0;
    const closed = new Promise<void>((r) => ctx.on("close", () => r()));
    const deadline = request === undefined ? Infinity : Date.now() + timeoutMin * 60_000;
    while (!(await Promise.race([closed.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), 2000))])) && Date.now() < deadline) {
      try {
        if (!isSignInPage(page.url(), s.canvasUrl, (await page.locator(SIGN_IN_FORM).count()) > 0)) saved = await saveSession(ctx, s.canvasUrl, s.sessionFile);
      } catch {
        // the window is closing
      }
    }
    const timedOut = Date.now() >= deadline;
    if (timedOut) await ctx.close();
    if (saved) saveCanvasAccount(io.env, label);
    if (request !== undefined) {
      await sendConnections(io.env);
      await reportLogin(io, request, saved ? "signed in" : timedOut ? `nobody signed in within ${timeoutMin} minutes` : "closed without a Canvas session", saved > 0);
    }
    io.out(saved ? `Closed. Canvas session saved (${s.sessionFile}). Check it with: ops-pc canvas probe${again}` : `Closed without a Canvas session. Run ops-pc canvas login${again} again and sign in.`);
    return saved ? 0 : 1;
  }
  if (cmd === "probe") {
    const r = await openReader({ ...s, headless: true });
    try {
      await r.page.goto(s.canvasUrl + "/");
      await checkSignedIn(r.page, s.canvasUrl);
      const first = firstCourseId(r.page.json());
      if (/^\d+$/.test(first)) await r.page.goto(`${s.canvasUrl}/courses/${first}/assignments`);
      for (const j of r.page.json()) io.out(`${j.method} ${j.path.split("?")[0]}${j.operations ? ` ${j.operations.join(",")}` : ""} ${j.status} ${shape(j.body)}`);
      for (const a of r.page.aborted()) io.out(`aborted ${a.method} ${a.path}`);
      return 0;
    } catch (e) {
      if (e instanceof SignInError) {
        io.err(e.message);
        return 1;
      }
      throw e;
    } finally {
      await r.close();
    }
  }
  if (cmd === "run") return canvasRun(args.slice(1), io);
  if (cmd === "status") return canvasStatus(io);
  io.err("usage: ops-pc canvas login [<label>] | probe [<label>] | run [--print] | status");
  return 2;
}

/** Tells the hub how the sign-in it asked for ended (v3.75): `{ok, note}` only, never a cookie. */
async function reportLogin(io: Io, id: string, note: string, ok: boolean): Promise<void> {
  try {
    const r = await signedFetch(io.env, "POST", `/d/v1/pc-agents/runs/${encodeURIComponent(id)}/result`, { ok, note }, io.fetch, 10_000);
    await r?.body?.cancel();
    if (!r?.ok) io.err(`canvas login: the hub did not take the result (${r ? r.status : "no hub device"})`);
  } catch (e) {
    io.err(`canvas login: result not sent (${(e as Error).name})`);
  }
}

/** Throws SignInError naming the page when the reader landed on a sign-in page. */
export async function checkSignedIn(page: ReadOnlyPage, canvasUrl: string): Promise<void> {
  if (isSignInPage(page.url(), canvasUrl, await page.hasSignInForm())) {
    const u = new URL(page.url());
    throw new SignInError(`sign-in page at ${u.origin}${u.pathname}: Canvas is signed out; run ops-pc canvas login`);
  }
}

/** A course id from what the dashboard loaded: dashboard cards, else the GraphQL enrollments. Never guessed. */
export function firstCourseId(json: CollectedJson[]): string {
  const cards = json.find((j) => j.path.startsWith("/api/v1/dashboard/dashboard_cards"))?.body;
  if (Array.isArray(cards) && cards.length > 0) return String((cards[0] as { id?: unknown }).id ?? "");
  for (const j of json) {
    const enr = (j.body as { data?: { legacyNode?: { enrollments?: unknown } } } | null)?.data?.legacyNode?.enrollments;
    if (Array.isArray(enr)) {
      for (const e of enr) {
        const id = (e as { course?: { _id?: unknown } } | null)?.course?._id;
        if (typeof id === "string" && /^\d+$/.test(id)) return id;
      }
    }
  }
  return "";
}
