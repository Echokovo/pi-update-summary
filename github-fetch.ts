/**
 * `api.github.com` requests with a process-wide concurrency cap and one backoff retry.
 *
 * A summary run fetches releases, commit ranges, and recent commits for every package at once, and
 * an unauthenticated GitHub API allows 60 requests per hour per IP. Without a cap the burst hits
 * the primary limit in one run; without a retry a single 429 discards a package that would have
 * answered one second later. Both are handled here so every caller goes through one path.
 */

/** GitHub's secondary limits tolerate a handful of parallel requests; more just spends the quota. */
const DEFAULT_MAX_CONCURRENT = 3;

/** A `Retry-After` longer than this is not worth blocking a summary run for; report it instead. */
const MAX_BACKOFF_MS = 60_000;

/** Fallback when a 429 carries neither `Retry-After` nor a usable `x-ratelimit-reset`. */
const FALLBACK_BACKOFF_MS = 5_000;

/** A rate-limited response: 429, or 403 with the primary quota at zero. */
export function isRateLimited(res: Response): boolean {
  if (res.status === 429) return true;
  return res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0";
}

/**
 * How long to wait before retrying, in milliseconds; null when the response names no window.
 *
 * `Retry-After` is either delta-seconds or an HTTP date; `x-ratelimit-reset` is epoch seconds.
 */
export function backoffMs(res: Response, now = Date.now()): number | null {
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }

  const reset = Number(res.headers.get("x-ratelimit-reset"));
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now);

  return null;
}

/** Hands out at most `max` concurrent slots, waking queued callers in arrival order. */
function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export interface GithubFetchDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  /** Injectable so a fake `Retry-After` date can be resolved against a fixed clock. */
  now?: () => number;
  maxConcurrent?: number;
}

/**
 * Builds the fetch function. The slot is released while waiting out a rate limit, so a backing-off
 * request does not stall the other packages' fetches behind it.
 */
export function createGithubApiFetch(deps: GithubFetchDeps) {
  const limit = createLimiter(deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  const now = deps.now ?? Date.now;

  return async function githubApiFetch(url: string, init?: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const res = await limit(() => deps.fetch(url, init));
      if (!isRateLimited(res) || attempt > 0) return res;

      const delay = backoffMs(res, now()) ?? FALLBACK_BACKOFF_MS;
      if (delay > MAX_BACKOFF_MS) return res;
      await deps.sleep(delay);
    }
  };
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The instance every GitHub API call in the extension uses. */
export const githubApiFetch = createGithubApiFetch({ fetch: (url, init) => fetch(url, init), sleep: defaultSleep });
