# pi-update-summary

[简体中文](README.md) | **English**

Fetch changelogs for [Pi](https://github.com/earendil-works/pi) packages with pending updates — including `pi` itself — write every source in full to local temp files, and ask the model to summarize what changed and whether upgrading looks safe.

> 🔗 Part of [**pi-share**](https://github.com/Echokovo/pi-share/blob/main/README.en.md) — a lightweight, low-cost Pi configuration setup.

> [!IMPORTANT]
> Forked from [`mblarsen/pi-extensions`](https://github.com/mblarsen/pi-extensions), package [`@mblarsen/pi-update-changelog`](https://www.npmjs.com/package/@mblarsen/pi-update-changelog) by [Michael Bøcker-Larsen](https://github.com/mblarsen). Extracted from that monorepo to keep only the on-demand changelog summarizer; the `package_changelog` tool is unregistered by default. Everything else stays under the original MIT license.

## Preview

The transcript renders a compact summary by default (two lines per package) and expands on `Ctrl+O` to show repository URLs, source file sizes, miss reasons, and skipped packages:

![Collapsed and expanded views of /update-summary in Pi transcript](docs/assets/transcript-preview.png)

## Install

From git:

```bash
pi install git:github.com/Echokovo/pi-update-summary
pi install git:github.com/Echokovo/pi-update-summary@v0.3.0  # pin a release
```

Or clone locally and install from the directory:

```bash
git clone git@github.com:Echokovo/pi-update-summary.git ~/pi-update-summary
pi install ~/pi-update-summary
```

## Usage

| Command | Description |
|---|---|
| `/update-summary [text]` | Fetch changelogs for every package with a pending update and ask the model to summarize them from local files |

`text` is optional and free-form. It is appended to the summary prompt as an extra request and echoed as a `📝` line in the transcript (Pi runs extension commands without adding them to the conversation, so this preserves what you typed):

```text
/update-summary                                     # summarize all pending updates + pi itself
/update-summary Focus on breaking changes in 1.10   # same summary, plus your follow-up question
```

`text` only refines the summary; it does not change which packages are fetched. To inspect a specific package or repository without a pending update, enable the [optional LLM tool](#optional-llm-tool) below.

## How sources are collected

- **npm packages**: collects GitHub releases (excluding releases older than the installed version), `CHANGELOG.md`, commits between the installed and latest versions, and any changelog section in the npm readme. Falls back to recent commits and then the full readme if none of those exist.
- **git-installed packages**: reads pending `HEAD..FETCH_HEAD` commits, recent 15 commits, and any local `CHANGELOG.md` in the checkout.
- **Pi itself**: although not listed in `settings.json`, the running build is compared against `@earendil-works/pi-coding-agent` on npm and reported as `pi` using GitHub releases only (the monorepo commit log mixes unrelated packages).
- **GitHub API rate limits & auth**: runs at most 3 concurrent requests to `api.github.com` and retries once on `429` or zero-quota `403` when `Retry-After` / `x-ratelimit-reset` is within one minute; longer windows report `rate limited by GitHub`. Auth resolves `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token` once per process (restart Pi after `gh auth login`).
- **Complete files on disk**: each run writes per-package files under `os.tmpdir()/pi/update-summary/<run-id>/` (`releases.md`, `changelog.md`, `commits.md`, `readme-changelog.md`, `recent-commits.md`, `readme.md`). The injected prompt instructs the model to read those local files rather than re-fetching over the network.
- **Session naming & quiet startup**: the first `/update-summary` in a fresh unnamed session names it `[YYMMDD] Update Summary`. The extension adds no startup update banner of its own; set `PI_SKIP_VERSION_CHECK=1` to silence Pi's built-in notice as well.

> [!TIP]
> Set `export PI_OFFLINE=1` to disable Pi's built-in startup package update check and fetch changelogs on demand with `/update-summary` instead.

## Optional LLM tool

`package_changelog` fetches release notes and changelogs for any named npm package or `owner/repo` on GitHub.

**Unregistered by default** so unused tool definitions are not included in every model request. To opt in, add this block to `~/.pi/agent/settings.json` and restart Pi:

```json
{
  "updateSummary": {
    "tool": true
  }
}
```

- `true` or `"always"`: registers the tool.
- `false`, `"auto"`, `"off"`, or omitted: leaves it unregistered.
- The legacy `updateChangelog` key is still read when `updateSummary` is absent; unrecognized values emit a startup warning rather than guessing.

## Development

```bash
npm ci
npm run check
```

`npm run check` runs `tsc --noEmit`, `node --test`, and `npm pack --dry-run` to verify the publish file list.

## License

MIT — see [LICENSE](LICENSE).

## Ecosystem

Part of the [**pi-share**](https://github.com/Echokovo/pi-share/blob/main/README.en.md) setup:

| Repository | Description |
|---|---|
| [pi-share](https://github.com/Echokovo/pi-share/blob/main/README.en.md) | Lightweight, low-cost Pi configuration (extensions, subagents, observational memory, 500k context cap) |
| [pi-ssh-tools](https://github.com/Echokovo/pi-ssh-tools/blob/main/README.en.md) | Explicit `/ssh` remote toolset (`ssh_read`, `ssh_write`, `ssh_edit`, `ssh_bash`) |
| [pi-ask-channel-reminder](https://github.com/Echokovo/pi-ask-channel-reminder/blob/master/README.en.md) | Push IM reminders via `pi-channels` when `ask_user_question` waits too long |
| **pi-update-summary** | This repo — fetch and summarize changelogs for pending Pi package updates on demand |
| [pi-hide-hf](https://github.com/Echokovo/pi-hide-hf/blob/main/README.en.md) | Hide HuggingFace models when `HF_TOKEN` is present |
