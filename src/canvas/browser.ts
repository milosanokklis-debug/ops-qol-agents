// Drives Chrome read-only. The reader's page handle can only open pages and read what they loaded:
// no click/fill/type/submit. Every non-GET request the page makes is aborted and logged, except a
// read-only GraphQL query to the Canvas origin's /api/graphql (see graphql.ts).
// Canvas data comes from the JSON the pages load themselves; the reader never issues its own requests.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isSignInPage } from "./signin.ts";
import { checkGraphqlRequest, isGraphqlLike } from "./graphql.ts";
import { TransientError } from "./errors.ts";
import { DEFAULT_GOTO_TIMEOUT_MS } from "./settings.ts";
import { dirname } from "node:path";
import { chromium, type BrowserContext, type Request, type Response } from "playwright";

export interface CollectedJson {
  method: string;
  /** pathname + search */
  path: string;
  status: number;
  body: unknown;
  /** For /api/graphql: the operation names of the request (names only, never query text). */
  operations?: string[];
}

export interface AbortedRequest {
  method: string;
  path: string;
}

export interface ReadOnlyPage {
  /** Opens a page and waits until it has loaded its data. */
  goto(url: string): Promise<void>;
  url(): string;
  /** True when the page shows a sign-in form. */
  hasSignInForm(): Promise<boolean>;
  /** JSON the pages loaded from the Canvas origin, in order. */
  json(): CollectedJson[];
  /** Fixed texts of the pages' API requests that failed, whatever their content type, in order. */
  failures(): string[];
  aborted(): AbortedRequest[];
  /** Operation names of the read-only GraphQL queries let through, in order. */
  graphqlOps(): string[];
}

export interface ReaderOptions {
  profileDir: string;
  canvasUrl: string;
  /** "chrome" (default) or "chromium" (Playwright's bundled browser). */
  channel?: string;
  headless?: boolean;
  /** Canvas session cookies saved by `canvas login`; added before the first page, saved back on close. */
  sessionFile?: string;
  /** Longest wait for a page to load, and for each thing asked of it afterwards. */
  gotoTimeoutMs?: number;
}

export interface Reader {
  page: ReadOnlyPage;
  close(): Promise<void>;
}

export const SIGN_IN_FORM = 'form#login_form, input[name="pseudonym_session[unique_id]"], input[type="password"]';
const IDLE_MS = 15_000;

/** Launch options shared by the reader and `canvas login`: the dedicated persistent profile, real Chrome. */
export async function launchProfile(o: ReaderOptions): Promise<BrowserContext> {
  const ctx = await chromium.launchPersistentContext(o.profileDir, {
    ...(o.channel === "chromium" ? {} : { channel: o.channel || "chrome" }),
    headless: o.headless ?? true,
    serviceWorkers: "block",
  });
  // serviceWorkers: "block" alone did not stop registration with the Chrome channel, so the API is also
  // removed before any page script runs, in the reader and in `canvas login` (so the profile never holds one).
  // A service worker could otherwise answer or send requests the reader does not see.
  // Workers are removed too: route() sees a dedicated worker's HTTP requests, but routeWebSocket() does not
  // see a worker's WebSocket, and init scripts do not run inside workers. The reader only needs the JSON
  // the page itself loads, so a page that leans on workers fails to parse, visibly, rather than write.
  await ctx.addInitScript(() => {
    const drop = (o: object, k: string) => {
      try {
        Object.defineProperty(o, k, { get: () => undefined, configurable: false });
      } catch {}
    };
    drop(Navigator.prototype, "serviceWorker");
    drop(globalThis, "Worker");
    drop(globalThis, "SharedWorker");
    // Other channels route() cannot see.
    drop(globalThis, "WebTransport");
    drop(globalThis, "RTCPeerConnection");
    drop(globalThis, "webkitRTCPeerConnection");
  });
  return ctx;
}

async function within<T>(promise: Promise<T>, ms: number, failure: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TransientError(failure)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function openReader(o: ReaderOptions): Promise<Reader> {
  const origin = new URL(o.canvasUrl).origin;
  const timeoutMs = o.gotoTimeoutMs ?? DEFAULT_GOTO_TIMEOUT_MS;
  const ctx = await launchProfile(o);
  const collected: CollectedJson[] = [];
  const aborted: AbortedRequest[] = [];
  const failures: string[] = [];
  const abortedHere = new WeakSet<Request>();
  const graphqlOps: string[] = [];
  // Operation names per GraphQL request the reader let through, so its response can be labelled.
  const opsOf = new WeakMap<object, string[]>();
  const reads = new Set<Promise<void>>();
  // Aborted writes are logged by path only: a query string can carry tokens.
  const pathOf = (u: string) => new URL(u).pathname;

  // Read only: anything but GET/HEAD is aborted before it leaves the browser. Sign-in state is
  // judged from where GETs land (redirects) and the page's form, so no write is ever needed.
  // The one exception is a GraphQL query (A 5): same origin, exact path /api/graphql, query definitions only.
  // A GET to any path that looks like GraphQL is checked the same way (only the exact path can pass),
  // so a mutation cannot ride in a query string either.
  await ctx.route("**/*", (route) => {
    const req = route.request();
    const m = req.method();
    const graphqlPath = isGraphqlLike(origin, req.url());
    if ((m === "GET" || m === "HEAD") && !graphqlPath) return route.continue();
    if (m === "GET" || m === "POST") {
      const d = checkGraphqlRequest(origin, m, req.url(), req.postData(), req.headers()["content-type"]);
      if (d.allow) {
        graphqlOps.push(...d.ops);
        opsOf.set(req, d.ops);
        return route.continue();
      }
    }
    aborted.push({ method: m, path: pathOf(req.url()) });
    abortedHere.add(req);
    return route.abort("blockedbyclient");
  });
  // WebSockets are not seen by route(): refuse every one before it connects.
  await ctx.routeWebSocket(/.*/, (ws) => {
    aborted.push({ method: "WEBSOCKET", path: pathOf(ws.url()) });
    void ws.close();
  });

  // The requests whose answers are Canvas data: the REST API, and GraphQL queries the reader let through.
  const isData = (req: Request) => {
    const u = new URL(req.url());
    return u.origin === origin && (u.pathname.startsWith("/api/v1/") || (u.pathname === "/api/graphql" && opsOf.has(req)));
  };
  const onResponse = (res: Response) => {
    if (!isData(res.request())) return;
    const u = new URL(res.url());
    const operations = opsOf.get(res.request());
    const status = res.status();
    if (status === 429 || status >= 500) failures.push(`Canvas API answered ${status}`);
    if (!(res.headers()["content-type"] ?? "").includes("json")) return;
    const read = res
      .text()
      .then((text) => {
        collected.push({ method: res.request().method(), path: u.pathname + u.search, status, body: JSON.parse(text.replace(/^while\(1\);/, "")), ...(operations ? { operations: [...operations] } : {}) });
      })
      .catch(() => {})
      .finally(() => reads.delete(read));
    reads.add(read);
  };
  ctx.on("response", onResponse);
  // A dropped connection or a body cut off mid-way. net::ERR_ABORTED is the page or a navigation cancelling its own request.
  ctx.on("requestfailed", (req) => {
    if (isData(req) && !abortedHere.has(req) && req.failure()?.errorText !== "net::ERR_ABORTED") failures.push("Canvas API request failed");
  });

  if (o.sessionFile && existsSync(o.sessionFile)) {
    try {
      await ctx.addCookies(JSON.parse(readFileSync(o.sessionFile, "utf8")));
    } catch {
      // A damaged file is no session: the page then shows sign-in and the run says to run canvas login.
    }
  }

  // A tab restored from the profile may have loaded before the guards were set: open a fresh one, close the rest.
  const restored = ctx.pages();
  const pw = await ctx.newPage();
  for (const p of restored) await p.close();
  const hasSignInForm = async () => (await within(pw.locator(SIGN_IN_FORM).count(), timeoutMs, "Canvas page did not answer")) > 0;
  let loaded = false;
  const page: ReadOnlyPage = {
    async goto(url) {
      if (new URL(url).origin !== origin) throw new Error("the reader only opens Canvas pages");
      loaded = false;
      const res = await pw.goto(url, { waitUntil: "load", timeout: timeoutMs });
      await pw.waitForLoadState("networkidle", { timeout: IDLE_MS }).catch(() => {});
      await within(Promise.allSettled([...reads]), timeoutMs, "Canvas data did not finish loading");
      // Second layer: if a service worker got in anyway (say, from an old profile), stop using this profile.
      if (ctx.serviceWorkers().length > 0) throw new Error("a service worker is active in the Canvas profile; refusing to read");
      const status = res?.status() ?? 0;
      if (status === 429 || status >= 500) throw new TransientError(`Canvas page answered ${status}`);
      loaded = true;
    },
    url: () => pw.url(),
    hasSignInForm,
    json: () => [...collected],
    failures: () => [...failures],
    aborted: () => [...aborted],
    graphqlOps: () => [...graphqlOps],
  };
  return {
    page,
    async close() {
      // Keep the saved session current (Canvas may rotate its session cookie), but only after a signed-in read.
      try {
        if (loaded && o.sessionFile && !isSignInPage(pw.url(), o.canvasUrl, await hasSignInForm().catch(() => true))) {
          await saveSession(ctx, o.canvasUrl, o.sessionFile);
        }
      } finally {
        await ctx.close();
      }
    },
  };
}

/** Key names of a JSON value, never its values: `[n]{a, b{c}, d[{e}]}`. */
export function shape(value: unknown, depth = 8): string {
  if (Array.isArray(value)) {
    const first = value.find((v) => v !== null && typeof v === "object");
    return `[${value.length}]` + (first !== undefined && depth > 0 ? shape(first, depth - 1) : "");
  }
  if (value !== null && typeof value === "object") {
    if (depth <= 0) return "{…}";
    const keys = Object.keys(value);
    // Keys that look like data (ids, names, uuids) rather than field names: print only how many there are.
    if (keys.some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || /\d{3,}/.test(k))) return `{${keys.length} keys}`;
    const parts = Object.entries(value as Record<string, unknown>).map(([k, v]) =>
      v !== null && typeof v === "object" ? k + shape(v, depth - 1) : k,
    );
    return `{${parts.join(", ")}}`;
  }
  return "";
}

/** Saves the session cookies for the Canvas host to a 0600 file. */
export async function saveSession(ctx: BrowserContext, canvasUrl: string, file: string): Promise<number> {
  const host = new URL(canvasUrl).hostname;
  const cookies = (await ctx.cookies()).filter((c) => c.domain.replace(/^\./, "") === host);
  if (cookies.length === 0) return 0;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // New 0600 temp file, then rename: never a half-written file, never a moment with wider permissions.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cookies), { mode: 0o600, flag: "w" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return cookies.length;
}
