/**
 * The GitHub token used for `api.github.com` calls.
 *
 * The extension cannot see a token pi's CLI does not export, and GitHub's unauthenticated quota is
 * 60 requests per hour, so a run that needs more than that reports nothing but rate limits. `gh`
 * already holds a usable token on most machines where this extension runs, so the environment wins
 * and `gh auth token` is the fallback.
 */
import { execFile } from "node:child_process";

/** `gh` is a local process; if it hangs, spending more than this before giving up is not worth it. */
const GH_TIMEOUT_MS = 3000;

export interface GithubTokenDeps {
  env?: Record<string, string | undefined>;
  /** `gh auth token`, injected so tests do not need the CLI. Resolves to null when it fails. */
  runGh?: () => Promise<string | null>;
}

function ghAuthToken(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("gh", ["auth", "token"], { timeout: GH_TIMEOUT_MS, maxBuffer: 10_000 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

/**
 * Resolves the token once per process. The result — including "no token" — is cached: the checks
 * run per package and per source, and re-running `gh` for each of them would cost more than the
 * quota it saves. A `gh auth login` after pi started therefore needs a restart to be picked up.
 */
export function createGithubTokenResolver(deps: GithubTokenDeps = {}) {
  const env = deps.env ?? process.env;
  const runGh = deps.runGh ?? ghAuthToken;
  let cached: Promise<string | null> | null = null;

  return function resolveGithubToken(): Promise<string | null> {
    cached ??= (async () => {
      // gh itself reads both names, so a token already exported for it is not asked for again.
      const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
      if (fromEnv) return fromEnv;
      const fromGh = (await runGh())?.trim();
      return fromGh ? fromGh : null;
    })();
    return cached;
  };
}

export const resolveGithubToken = createGithubTokenResolver();
