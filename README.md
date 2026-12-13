# pi-update-summary

Fetches changelogs for Pi packages with updates waiting — including pi itself — or for one npm package or GitHub repository, writes every source to local files, and asks the model to summarize them.

> [!IMPORTANT]
> This is a fork of [`mblarsen/pi-extensions`](https://github.com/mblarsen/pi-extensions), package [`@mblarsen/pi-update-changelog`](https://www.npmjs.com/package/@mblarsen/pi-update-changelog) by [Michael Bøcker-Larsen](https://github.com/mblarsen). It is extracted from that monorepo and keeps only the on-demand changelog summarizer. The `package_changelog` tool is not registered by default. Everything else is upstream work under the original MIT license.

## Install

From git:

```bash
pi install git:github.com/Echokovo/pi-update-summary
pi install git:github.com/Echokovo/pi-update-summary@v0.3.0  # pin a release
```

Or clone it and point Pi at the directory:

```bash
git clone git@github.com:Echokovo/pi-update-summary.git ~/pi-update-summary
pi install ~/pi-update-summary
```

## Usage

| Command | Description |
|---|---|
| `/update-summary [text]` | Fetch changelogs for every package with a pending update and ask the model to summarize them from those files |

`text` is optional and free-form. Whatever follows the command is passed to the model as an extra request appended to the summary prompt:

```
/update-summary                                   # every package with a pending update, plus pi itself
/update-summary 顺便向我介绍 pi 1.8.0 的更新        # the same summary, plus that question
```

The text only refines the summary. It does not select what to fetch, so a package named in it still needs a pending update to produce files — there is no way to ask for one specific package or repository from this command. The text is echoed in the transcript as a `📝` line: Pi runs extension commands without adding them to the conversation, so the message the command injects is the only place it can appear.

For npm packages the command collects published GitHub releases, `CHANGELOG.md`, the commits between the installed and latest version, and a changelog section from the readme. Releases older than the installed version are left out. When none of those sources exist it falls back to recent commits and then to the readme. For git-installed packages it reads the pending commits, recent commits, and a local `CHANGELOG.md`.

Requests to `api.github.com` run at most three at a time and are retried once when GitHub answers `429`, or `403` with the quota at zero, waiting out `Retry-After` or `x-ratelimit-reset` up to a minute; a longer window is reported as `rate limited by GitHub` instead of blocking the run. The token comes from `GITHUB_TOKEN` or `GH_TOKEN`, and falls back to `gh auth token`, so a machine already logged in with `gh` gets GitHub's 5000/hour quota instead of 60. The token is resolved once per process — after `gh auth login`, restart pi.

pi itself is not listed in `settings.json`. The command compares the running build against `@earendil-works/pi-coding-agent` on npm, reports it as `pi` when a newer version exists, and uses GitHub releases only — the repository is a monorepo whose commit log mixes unrelated packages.

Each run writes one directory per package under `os.tmpdir()/pi/update-summary/<run-id>/`, with one file per source (`releases.md`, `changelog.md`, `commits.md`, `readme-changelog.md`, `recent-commits.md`, `readme.md`). Each written source is complete. The injected message is visible in the transcript and tells the model to read the files instead of fetching the same sources again over the network.

The transcript shows the run directory and its local start time, the text you typed, and one line per package with its source count and total size. Expanding adds the repository URL, the local checkout of a git-installed package, every file with its label and size, the sources that were tried and came back empty with the reason (`✗ CHANGELOG.md: not found on main or master`, `✗ GitHub releases: rate limited by GitHub`), and the packages the update check skipped with the reason (`up to date (1.2.0)`, `pinned to a version`). A package where nothing could be fetched is listed without a file and carries its reasons, so an empty result is distinguishable from "nothing changed". The directory lives under the OS temp directory and is left in place for the session.

On the first run in a fresh session the command also names the session `[YYMMDD] Update Summary`, so it is easy to spot in the session list.

The extension adds no startup reminder of its own: Pi already announces packages with pending updates when it starts, and a second line saying the same thing only adds noise. The update check runs when `/update-summary` is typed, and `PI_SKIP_VERSION_CHECK=1` silences Pi's own `Update Available` notice if you want the two notices gone.

## LLM tool

`package_changelog` — fetch changelog and release notes for an npm package or GitHub repository. Shows version history and recent changes.

**The tool is not registered by default.** A registered tool is part of every request, even when unused, so the default keeps it out; `/update-summary` covers the pending updates on demand, and this tool is the way to read one named package or repository without an update waiting.

To put the tool back in every request, opt in from `~/.pi/agent/settings.json`:

```json
{
  "updateSummary": {
    "tool": true
  }
}
```

`true` (or `"always"`) registers the tool. `false`, `"auto"`, `"off"`, or no setting at all leaves it unregistered. The legacy `updateChangelog` block is still read when `updateSummary` is absent. An unrecognized value is reported as a warning instead of being guessed at. Restart Pi for a change to take effect.

> [!TIP]
> Set `export PI_OFFLINE=1` to disable Pi's built-in startup package update check and fetch changelogs on demand with `/update-summary` instead.

## Development

```bash
npm ci
npm run check
```

`npm run check` runs the typecheck, the tests, and a `npm pack --dry-run` that verifies which files would be published.
