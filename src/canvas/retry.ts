// Retries a Canvas read on transient errors: wait baseMs, then 2 x baseMs, ..., each times a jitter of 0.5 to 1.5.
import { isTransient } from "./errors.ts";

export interface RetryOptions {
  attempts: number;
  baseMs: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function withRetry<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const sleep = o.sleep ?? wait;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= o.attempts || !isTransient(e)) throw e;
      await sleep(o.baseMs * 2 ** (attempt - 1) * (0.5 + Math.random()));
    }
  }
}
