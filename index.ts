import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";

import { readToolConfig } from "./settings.ts";
import { githubApiFetch } from "./github-fetch.ts";
import { resolveGithubToken } from "./github-token.ts";
import { buildSummaryPrompt, isGithubRepoPath, summaryMessageLines, summarySessionName } from "./summary.ts";
import { writeChangelogFiles, type ChangelogSource, type ChangelogStore, type SkippedPackage, type SourceMiss, type UpdateSummary } from "./changelog-store.ts";

import { Box, Text } from "@earendil-works/pi-tui";

const NPM_REGISTRY = "https://registry.npmjs.org";
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours cooldown

/** The npm package that ships the running pi CLI. */
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_DISPLAY_NAME = "pi";

/**
 * What one fetcher produced. A `null` text alone cannot tell a 404 from a rate limit, so every
 * fetcher also says why it came back empty and the reason reaches the transcript.
 */
type Fetched = { text: string; reason?: undefined } | { text: null; reason: string };

/** Wraps a text result so a caller can `.text` it without a helper at every call site. */
function fetched(text: string): Fetched {
  return { text };
}

function httpFailure(res: Response, on: string): string {
  if (res.status === 404) return `not found on ${on}`;
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    return `rate limited by ${on}`;
  }
  return `HTTP ${res.status} from ${on}`;
}

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface PackageUpdate {
  displayName: string;
  /** npm package to query when it differs from the display name, as it does for pi itself. */
  npmName?: string;
  source: string;
  type: "npm" | "git";
  currentVersion: string;
  latestVersion: string;
  installPath?: string;
}

function parseNpmSource(source: string): { name: string; tag?: string } | null {
  const match = source.match(/^npm:(@?[^@]+)(?:@(.+))?$/);
  if (!match) return null;
  return { name: match[1], tag: match[2] };
}

function parseGitSource(source: string): { host: string; path: string; ref?: string } | null {
  const match = source.match(/^git:([^/]+)\/(.+?)(?:@(.+))?$/);
  if (!match) return null;
  return { host: match[1], path: match[2], ref: match[3] };
}

/** `git:github.com/owner/repo@ref` -> `https://github.com/owner/repo`; null for other hosts. */
function gitSourceRepoUrl(source: string): string | null {
  const parsed = parseGitSource(source);
  if (!parsed || parsed.host !== "github.com") return null;
  return `https://github.com/${parsed.path}`;
}

async function getInstalledVersion(packageName: string, agentDir: string): Promise<string | null> {
  try {
    const pkgJsonPath = join(agentDir, "npm", "node_modules", packageName, "package.json");
    if (!existsSync(pkgJsonPath)) return null;
    const content = await readFile(pkgJsonPath, "utf-8");
    const pkg = JSON.parse(content);
    return pkg.version ?? null;
  } catch {
    return null;
  }
}

async function fetchLatestNpmVersion(packageName: string): Promise<Fetched> {
  try {
    const url = `${NPM_REGISTRY}/${encodeURIComponent(packageName)}`;
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) return { text: null, reason: httpFailure(response, "npm") };
    const data = (await response.json()) as any;
    const version = data["dist-tags"]?.latest;
    return version ? fetched(version) : { text: null, reason: "no latest dist-tag on npm" };
  } catch (err) {
    return { text: null, reason: errorReason(err) };
  }
}

function isNewerVersion(latest: string, current: string): boolean {
  const parseV = (v: string) => {
    const m = v.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [parseInt(m[1]), parseInt(m[2]), parseInt(m[3])] : [0, 0, 0];
  };
  const l = parseV(latest);
  const c = parseV(current);
  for (let i = 0; i < 3; i++) {
    if (l[i] !== c[i]) return l[i] > c[i];
  }
  return false;
}

async function getGitHubHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "pi-coding-agent",
  };
  // Exported token first, then whatever `gh auth login` stored on this machine.
  const token = await resolveGithubToken();
  if (token) {
    headers["Authorization"] = `token ${token}`;
  }
  return headers;
}

/** `https://github.com/owner/repo.git` -> `owner/repo`; null for anything not on GitHub. */
function githubRepoFromUrl(repoUrl: string | null | undefined): string | null {
  if (!repoUrl) return null;
  const match = repoUrl.match(/github\.com\/([^/]+\/[^/]+)/);
  return match ? match[1].replace(/\.git$/, "") : null;
}

async function fetchGithubChangelogFile(ownerSlashRepo: string): Promise<Fetched> {
  const branches = ["main", "master"];
  const files = ["CHANGELOG.md", "changelog.md", "CHANGELOG", "HISTORY.md", "history.md"];
  let lastError: string | undefined;

  for (const branch of branches) {
    for (const file of files) {
      try {
        const url = `https://raw.githubusercontent.com/${ownerSlashRepo}/${branch}/${file}`;
        const res = await fetch(url, { method: "GET" });
        if (res.ok) {
          const text = await res.text();
          if (text && text.trim().length > 10) {
            return fetched(text);
          }
        } else if (res.status !== 404) {
          lastError = httpFailure(res, "raw.githubusercontent.com");
        }
      } catch (err) {
        lastError = errorReason(err);
      }
    }
  }
  return { text: null, reason: lastError ?? "not found on main or master" };
}

async function fetchLocalChangelogFile(installPath: string): Promise<Fetched> {
  const files = ["CHANGELOG.md", "changelog.md", "CHANGELOG", "HISTORY.md", "history.md"];
  for (const file of files) {
    try {
      const p = join(installPath, file);
      if (existsSync(p)) {
        const text = await readFile(p, "utf-8");
        if (text && text.trim().length > 10) {
          return fetched(text);
        }
      }
    } catch {
      // check next
    }
  }
  return { text: null, reason: "no changelog file in the checkout" };
}

/** `sha date subject` per commit, the shape both compare and recent-commit fetches report. */
function formatGitHubCommits(commits: any[]): string {
  return commits.map((c: any) => {
    const hash = c.sha.slice(0, 7);
    const date = c.commit.author?.date ? c.commit.author.date.slice(0, 10) : "";
    const msg = c.commit.message.split('\n')[0];
    return `${hash} ${date} ${msg}`;
  }).join('\n');
}

/** Commit count for a formatted log, so a source line says how much it holds before it is read. */
function commitCount(text: string): number {
  return text.split("\n").filter(Boolean).length;
}

/**
 * Recent commits, for packages that publish neither releases, version tags, nor a changelog — the
 * commit log is then the only record of what changed.
 */
async function fetchGitHubRecentCommits(ownerRepo: string, perPage = 30): Promise<Fetched> {
  try {
    const url = `https://api.github.com/repos/${ownerRepo}/commits?per_page=${perPage}`;
    const res = await githubApiFetch(url, { headers: await getGitHubHeaders() });
    if (!res.ok) return { text: null, reason: httpFailure(res, "GitHub") };
    const commits = (await res.json()) as any[];
    if (!commits.length) return { text: null, reason: "no commits in the repository" };
    return fetched(formatGitHubCommits(commits));
  } catch (err) {
    return { text: null, reason: errorReason(err) };
  }
}

/**
 * The commits between two versions. Only the delta is returned: commits older than the installed
 * version are not part of the update, so they would add noise without answering what changed.
 */
async function fetchGitHubCommits(ownerRepo: string, base: string, head: string): Promise<Fetched> {
  try {
    const headers = await getGitHubHeaders();
    let compareUrl = `https://api.github.com/repos/${ownerRepo}/compare/v${base}...v${head}`;
    let compareRes = await githubApiFetch(compareUrl, { headers });

    if (!compareRes.ok) {
      compareUrl = `https://api.github.com/repos/${ownerRepo}/compare/${base}...${head}`;
      compareRes = await githubApiFetch(compareUrl, { headers });
    }
    if (!compareRes.ok) return { text: null, reason: httpFailure(compareRes, "GitHub") };

    const data = (await compareRes.json()) as any;
    if (!data.commits || !data.commits.length) return { text: null, reason: `no commits between ${base} and ${head}` };
    return fetched(formatGitHubCommits(data.commits.reverse()));
  } catch (err) {
    return { text: null, reason: errorReason(err) };
  }
}

interface NpmPackageDoc {
  repoUrl: string | null;
  readme: string | null;
  /** Set when the registry could not be read, so a package with no sources says why. */
  reason?: string;
}

/** Registry data for one package version: where the source lives and the readme it publishes. */
async function fetchNpmPackageDoc(packageName: string, version: string): Promise<NpmPackageDoc> {
  try {
    const url = `${NPM_REGISTRY}/${encodeURIComponent(packageName)}/${version}`;
    const response = await fetch(url, { headers: { Accept: "application/json" } });
    if (!response.ok) return { repoUrl: null, readme: null, reason: httpFailure(response, "npm") };
    const data = (await response.json()) as any;

    const repo = data.repository;
    let repoUrl: string | null = null;
    if (typeof repo === "object" && repo?.url) repoUrl = repo.url;
    else if (typeof repo === "string") repoUrl = repo;
    if (repoUrl) {
      repoUrl = repoUrl.replace(/^git\+/, "").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
    }

    return { repoUrl, readme: data.readme ?? null };
  } catch (err) {
    return { repoUrl: null, readme: null, reason: errorReason(err) };
  }
}

/** The changelog section of an npm readme, or null when the readme has none. */
function readmeChangelogSection(readme: string | null): string | null {
  if (!readme) return null;
  const section = readme.match(/#{1,3}\s+changelog[\s\S]*?(?=#{1,2}\s+[A-Z]|$)/i);
  return section ? section[0].trim() : null;
}

/** One changelog body for display: release notes when the repo has them, else the readme. */
async function fetchNpmChangelog(packageName: string, version: string): Promise<{ changelog: string | null; repoUrl: string | null }> {
  const { repoUrl, readme } = await fetchNpmPackageDoc(packageName, version);

  const githubRepo = githubRepoFromUrl(repoUrl);
  if (githubRepo) {
    const releases = await fetchGitHubReleases(githubRepo);
    if (releases.text !== null) return { changelog: releases.text, repoUrl };
  }

  const section = readmeChangelogSection(readme);
  if (section) return { changelog: section.slice(0, 3000), repoUrl };

  return { changelog: readme ? readme.slice(0, 2000) : null, repoUrl };
}

/**
 * Every source available for one npm package, untruncated, for the on-disk store. The fetches run
 * in parallel but are collected in a fixed order so files and prompt stay stable between runs.
 */
async function collectNpmSources(
  packageName: string,
  latestVersion: string,
  installedVersion: string | null,
  options: { includeCommits?: boolean } = {},
): Promise<{ sources: ChangelogSource[]; missing: SourceMiss[]; repoUrl: string | null }> {
  const doc = await fetchNpmPackageDoc(packageName, latestVersion);
  const { readme, repoUrl } = doc;
  const githubRepo = githubRepoFromUrl(repoUrl);
  const includeCommits = options.includeCommits ?? true;

  const sources: ChangelogSource[] = [];
  const missing: SourceMiss[] = [];

  if (!githubRepo) {
    missing.push({ label: "GitHub releases", reason: doc.reason ?? "npm metadata names no GitHub repository" });
  } else {
    const commitsRange = `Commits ${installedVersion ?? "?"}...${latestVersion}`;
    const commitsOmitted = !includeCommits
      ? "omitted: the monorepo commit log mixes unrelated packages"
      : !installedVersion
        ? "no installed version to compare"
        : installedVersion === latestVersion
          ? "installed version is already the latest"
          : null;

    const [releases, changelogFile, commits] = await Promise.all([
      fetchGitHubReleases(githubRepo, installedVersion ?? undefined),
      fetchGithubChangelogFile(githubRepo),
      commitsOmitted ? Promise.resolve(null) : fetchGitHubCommits(githubRepo, installedVersion!, latestVersion),
    ]);

    if (releases.text !== null) sources.push({ label: "GitHub releases", file: "releases.md", text: releases.text });
    else missing.push({ label: "GitHub releases", reason: releases.reason });

    if (changelogFile.text !== null) sources.push({ label: "CHANGELOG.md", file: "changelog.md", text: changelogFile.text });
    else missing.push({ label: "CHANGELOG.md", reason: changelogFile.reason });

    if (commits === null) missing.push({ label: commitsRange, reason: commitsOmitted! });
    else if (commits.text !== null) sources.push({ label: `${commitsRange} (${commitCount(commits.text)})`, file: "commits.md", text: commits.text });
    else missing.push({ label: commitsRange, reason: commits.reason });
  }

  const section = readmeChangelogSection(readme);
  if (section) {
    sources.push({ label: "npm readme changelog", file: "readme-changelog.md", text: section });
  } else {
    missing.push({
      label: "npm readme changelog",
      reason: readme ? "no changelog section in the readme" : doc.reason ?? "readme not published on npm",
    });
  }

  // A package can publish nothing: no releases, no tags to compare, no changelog file, no readme
  // section. Without a fallback such a package produces an empty summary, so try the commit log
  // and then the readme before giving up.
  if (sources.length === 0 && githubRepo) {
    const recent = await fetchGitHubRecentCommits(githubRepo);
    if (recent.text !== null) {
      sources.push({
        label: `Recent commits (${commitCount(recent.text)}, no version tags in the repository)`,
        file: "recent-commits.md",
        text: recent.text,
      });
    } else missing.push({ label: "Recent commits", reason: recent.reason });
  }
  if (sources.length === 0 && readme) {
    sources.push({ label: "npm readme", file: "readme.md", text: readme });
  }

  return { sources, missing, repoUrl };
}

async function fetchGitHubReleases(ownerSlashRepo: string, installedVersion?: string): Promise<Fetched> {
  try {
    const url = `https://api.github.com/repos/${ownerSlashRepo}/releases?per_page=15`;
    const response = await githubApiFetch(url, { headers: await getGitHubHeaders() });
    if (!response.ok) return { text: null, reason: httpFailure(response, "GitHub") };
    const releases = (await response.json()) as any[];
    if (!releases.length) return { text: null, reason: "no releases published" };

    let visible = releases.slice(0, 15);
    if (installedVersion) {
      const installedIndex = visible.findIndex(
        (r: any) => r.tag_name === installedVersion || r.tag_name === `v${installedVersion}`,
      );
      // Releases older than the installed version are not part of the update. Tags that do not
      // match (or are missing from the first page) keep the full list.
      if (installedIndex >= 0) visible = visible.slice(0, installedIndex + 1);
    }

    return fetched(visible.map((r: any) => {
      let title = `## ${r.tag_name} (${r.published_at?.slice(0, 10) ?? "unknown"})`;
      if (installedVersion && (r.tag_name === installedVersion || r.tag_name === `v${installedVersion}`)) {
        title += `  <-- INSTALLED VERSION`;
      }
      return `${title}\n${r.body ?? "No release notes."}`;
    }).join("\n\n"));
  } catch (err) {
    return { text: null, reason: errorReason(err) };
  }
}

async function readGitLog(installPath: string, args: string[], pi: ExtensionAPI): Promise<Fetched> {
  try {
    const res = await pi.exec("git", [...args, "--format=%h %cd %s", "--date=short", "--no-color"], {
      cwd: installPath,
      timeout: 10000,
    });
    const text = res.stdout.trim();
    if (res.code !== 0) return { text: null, reason: res.stderr.trim().split("\n")[0] || `git log exited ${res.code}` };
    return text ? fetched(text) : { text: null, reason: "no commits" };
  } catch (err) {
    return { text: null, reason: errorReason(err) };
  }
}

/** Every local source for a git-installed package, one file per source for the model to read. */
async function collectGitSources(installPath: string, pi: ExtensionAPI): Promise<{ sources: ChangelogSource[]; missing: SourceMiss[] }> {
  const [pending, recent, changelog] = await Promise.all([
    readGitLog(installPath, ["log", "HEAD..FETCH_HEAD"], pi),
    readGitLog(installPath, ["log", "-n", "15"], pi),
    fetchLocalChangelogFile(installPath),
  ]);

  const sources: ChangelogSource[] = [];
  const missing: SourceMiss[] = [];

  if (pending.text !== null) {
    sources.push({ label: `New commits (HEAD..FETCH_HEAD: ${commitCount(pending.text)})`, file: "commits.md", text: pending.text });
  } else missing.push({ label: "New commits (HEAD..FETCH_HEAD)", reason: pending.reason });

  if (recent.text !== null) sources.push({ label: `Recent commits (${commitCount(recent.text)})`, file: "recent-commits.md", text: recent.text });
  else missing.push({ label: "Recent commits", reason: recent.reason });

  if (changelog.text !== null) sources.push({ label: "CHANGELOG.md", file: "changelog.md", text: changelog.text });
  else missing.push({ label: "CHANGELOG.md", reason: changelog.reason });

  return { sources, missing };
}

export default async function (pi: ExtensionAPI) {
  const toolConfig = await readToolConfig();
  let lastCheckTime = 0;

  /** pi itself is not listed in settings.json, so it is compared against the running build. */
  async function checkPiUpdate(): Promise<PackageUpdate | null> {
    const latest = await fetchLatestNpmVersion(PI_PACKAGE);
    if (latest.text === null || !isNewerVersion(latest.text, VERSION)) return null;
    return {
      displayName: PI_DISPLAY_NAME,
      npmName: PI_PACKAGE,
      source: `npm:${PI_PACKAGE}`,
      type: "npm",
      currentVersion: VERSION,
      latestVersion: latest.text,
    };
  }

  /** Packages skipped by the check, with a reason, so an absent package is explainable. */
  async function checkUpdates(pi: ExtensionAPI): Promise<{ updates: PackageUpdate[]; skipped: SkippedPackage[] }> {
    const agentDir = getAgentDir();
    const settingsPath = join(agentDir, "settings.json");
    let packages: any[] = [];
    try {
      packages = JSON.parse(await readFile(settingsPath, "utf-8")).packages ?? [];
    } catch { return { updates: [], skipped: [] }; }

    const skipped: SkippedPackage[] = [];
    const seen = new Set<string>();
    const checks = packages.map(async (pkg): Promise<PackageUpdate | null> => {
      const source = typeof pkg === "string" ? pkg : pkg.source;
      if (!source || seen.has(source)) return null;
      seen.add(source);

      if (source.startsWith("/") || source.startsWith(".") || source.startsWith("file:")) {
        skipped.push({ displayName: source, reason: "installed from a local path" });
        return null;
      }
      if (source.match(/@\d+\.\d+\.\d+$/)) {
        skipped.push({ displayName: source, reason: "pinned to a version" });
        return null;
      }

      const npmParsed = parseNpmSource(source);
      if (npmParsed) {
        const installedVersion = await getInstalledVersion(npmParsed.name, agentDir);
        if (!installedVersion) {
          skipped.push({ displayName: npmParsed.name, reason: "not installed in the agent directory" });
          return null;
        }
        const latest = await fetchLatestNpmVersion(npmParsed.name);
        if (latest.text === null) {
          skipped.push({ displayName: npmParsed.name, reason: `npm registry: ${latest.reason}` });
          return null;
        }
        if (!isNewerVersion(latest.text, installedVersion)) {
          skipped.push({ displayName: npmParsed.name, reason: `up to date (${installedVersion})` });
          return null;
        }

        return {
          displayName: npmParsed.name,
          currentVersion: installedVersion,
          latestVersion: latest.text,
          source,
          type: "npm",
        };
      }

      const gitParsed = parseGitSource(source);
      if (gitParsed) {
        const installPath = join(agentDir, "git", gitParsed.host, gitParsed.path);
        const displayName = `${gitParsed.host}/${gitParsed.path}`;
        if (!existsSync(installPath)) {
          skipped.push({ displayName, reason: "not cloned in the agent directory" });
          return null;
        }

        try {
          const gitFetch = await pi.exec("git", ["fetch", "--quiet"], { cwd: installPath, timeout: 15000 });
          if (gitFetch.code !== 0) {
            skipped.push({ displayName, reason: `git fetch exited ${gitFetch.code}` });
            return null;
          }
          const res = await pi.exec("git", ["log", "HEAD..FETCH_HEAD", "--oneline"], { cwd: installPath, timeout: 5000 });
          if (res.code === 0 && res.stdout.trim() !== "") {
            return {
              displayName,
              currentVersion: "installed",
              latestVersion: "remote",
              source,
              type: "git",
              installPath,
            };
          }
          skipped.push({ displayName, reason: "up to date" });
        } catch (err) {
          skipped.push({ displayName, reason: `git check failed: ${errorReason(err)}` });
        }
        return null;
      }

      skipped.push({ displayName: source, reason: "source type not supported" });
      return null;
    });

    const [piUpdate, extensionUpdates] = await Promise.all([
      checkPiUpdate(),
      Promise.all(checks),
    ]);
    const updates = extensionUpdates.filter((r): r is PackageUpdate => r !== null);
    // The checks run in parallel, so the order they push in is not the settings order.
    skipped.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return { updates: piUpdate ? [piUpdate, ...updates] : updates, skipped };
  }

  /** Fetches every changelog source for each package with an update waiting. */
  async function collectUpdateSummaries(): Promise<{ summaries: UpdateSummary[]; skipped: SkippedPackage[] }> {
    const { updates, skipped } = await checkUpdates(pi);
    const summaries = await Promise.all(
      updates.map(async (update): Promise<UpdateSummary> => {
        const base = {
          displayName: update.displayName,
          currentVersion: update.currentVersion,
          latestVersion: update.latestVersion,
          source: update.source,
          type: update.type,
        };

        if (update.type === "npm") {
          const packageName = update.npmName ?? update.displayName;
          const { sources, missing, repoUrl } = await collectNpmSources(
            packageName,
            update.latestVersion,
            update.currentVersion,
            { includeCommits: packageName !== PI_PACKAGE },
          );
          return { ...base, repoUrl, sources, missing };
        }

        const collected = update.installPath
          ? await collectGitSources(update.installPath, pi)
          : { sources: [], missing: [{ label: "Local checkout", reason: "install path unknown" }] };
        return {
          ...base,
          repoUrl: update.source ? gitSourceRepoUrl(update.source) : null,
          installPath: update.installPath,
          ...collected,
        };
      }),
    );
    return { summaries, skipped };
  }

  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup") return;
    if (process.env.PI_OFFLINE) return;
    if (!ctx.hasUI) return;

    const now = Date.now();
    if (now - lastCheckTime < UPDATE_CHECK_INTERVAL_MS) return;
    lastCheckTime = now;

    checkUpdates(pi).then(({ updates }) => {
      if (updates.length === 0) return;
      const count = updates.length;
      const line = `📦 ${count} package${count > 1 ? 's have' : ' has'} updates — run /update-summary for changelogs`;
      ctx.ui.notify(line, "info");
    }).catch(() => {});
  });

  // The injected prompt is mostly paths, so the transcript shows a compact line per package and
  // expands to the file list. The request is part of the compact view: the command line itself
  // never reaches the transcript.
  pi.registerMessageRenderer<ChangelogStore>("update-summary", (message, { expanded, outputPad }, theme) => {
    const store = message.details ?? { dir: "disk", packages: [] };
    const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
    const lines = summaryMessageLines(store, expanded).map((line) =>
      line.style === "plain" ? line.text : theme.fg(line.style, line.text),
    );

    box.addChild(new Text(lines.join("\n"), 0, 0));
    return box;
  });

  pi.registerCommand("update-summary", {
    description: "Fetch changelogs to local files and ask the model to summarize them",
    handler: async (args, ctx) => {
      // The first summary run of a fresh session names it so it is easy to find later.
      if (pi.getSessionName() === undefined && !ctx.sessionManager.getEntries().some((e) => e.type === "message")) {
        pi.setSessionName(summarySessionName(new Date()));
      }
      const instruction = args.trim();
      ctx.ui.notify("Checking installed packages for updates…", "info");

      const { summaries, skipped } = await collectUpdateSummaries();

      if (summaries.length === 0) {
        // Nothing was fetched, so a typed request would have no files to answer from.
        ctx.ui.notify(
          instruction ? "No package updates available — the extra text has no changelogs to read" : "No package updates available",
          "warning",
        );
        return;
      }

      let store: ChangelogStore;
      try {
        store = await writeChangelogFiles(summaries, { skipped });
      } catch (err) {
        ctx.ui.notify(`Could not write changelog files: ${(err as Error).message}`, "error");
        return;
      }

      // The store travels with the message as details; the request rides along so the transcript
      // can show what the user typed and the session file records it.
      if (instruction) store.request = instruction;

      // The full text lives on disk, so only paths and metadata are injected. The message is
      // visible: the user sees where the files went, and details drive the compact renderer.
      pi.sendMessage(
        {
          customType: "update-summary",
          content: buildSummaryPrompt(store, instruction),
          display: true,
          details: store,
        },
        { triggerTurn: true },
      );
    },
  });

  if (toolConfig.warning) {
    pi.on("session_start", (_event, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(toolConfig.warning!, "warning");
    });
  }

  // Registering nothing keeps the tool out of the model's request entirely; /update-summary covers the same ground.
  if (!toolConfig.registerTool) return;

  pi.registerTool({
    name: "package_changelog",
    label: "Package Changelog",
    description: "Fetch changelog and release notes for an npm package or GitHub repository. Shows version history and recent changes.",
    promptSnippet: "Check package changelog or release notes",
    promptGuidelines: ["Use package_changelog when the user asks what changed in a pi extension package or npm package."],
    parameters: Type.Object({
      package: Type.String({ description: "npm package name (e.g. 'pi-ask-user') or GitHub repo path (e.g. 'user/repo')" }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const { package: packageName } = params;

      if (isGithubRepoPath(packageName)) {
        const releases = await fetchGitHubReleases(packageName);
        if (releases.text !== null) {
          return {
            content: [{ type: "text", text: `## ${packageName} — Recent Releases\n\n${releases.text}` }],
            details: { type: "github", owner: packageName.split("/")[0], repo: packageName.split("/")[1] },
          };
        }
        return {
          content: [{ type: "text", text: `No releases found for ${packageName} (${releases.reason})` }],
          details: { type: "github", owner: packageName.split("/")[0], repo: packageName.split("/")[1] },
        };
      }

      const agentDir = getAgentDir();
      const latest = await fetchLatestNpmVersion(packageName);
      const latestVersion = latest.text ?? "unknown";
      const installedVersion = await getInstalledVersion(packageName, agentDir);

      const { changelog, repoUrl } = await fetchNpmChangelog(
        packageName,
        latestVersion !== "unknown" ? latestVersion : "latest"
      );

      let text = `## ${packageName}\n`;
      text += `Installed: ${installedVersion ?? "not installed"} | Latest: ${latestVersion}\n`;
      if (repoUrl) text += `Repository: ${repoUrl}\n\n`;

      if (changelog) {
        text += changelog.slice(0, 3000);
      } else {
        text += "No changelog available. ";
        if (repoUrl) text += `Check the repository: ${repoUrl}`;
        else text += "Try searching npm or GitHub directly.";
      }

      return {
        content: [{ type: "text", text }],
        details: { type: "npm", name: packageName, installed: installedVersion, latest: latestVersion },
      };
    },
  });
}