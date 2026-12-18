// A fetch for one mailbox run that retries transient failures: a network error, 429 or 5xx. At most 3 attempts,
// waiting base, then 2 x base (OPS_PC_EMAIL_RETRY_BASE_MS, 500 ms by default). The last answer or error is returned.
// A request whose own timeout fired is not retried: its signal stays aborted.
import type { Env } from "../common/paths.ts";

const ATTEMPTS = 3;

export function retryingFetch(fetchFn: typeof fetch, env: Env): typeof fetch {
  const n = Number(env.OPS_PC_EMAIL_RETRY_BASE_MS ?? 500);
  const base = Number.isFinite(n) && n >= 0 ? n : 500;
  return async (input, init) => {
    for (let attempt = 1; ; attempt++) {
      const last = attempt === ATTEMPTS;
      try {
        const r = await fetchFn(input, init);
        if (last || !(r.status === 429 || r.status >= 500)) return r;
        await r.body?.cancel();
      } catch (e) {
        if (last || init?.signal?.aborted) throw e;
      }
      await new Promise((ok) => setTimeout(ok, base * 2 ** (attempt - 1)));
    }
  };
}
