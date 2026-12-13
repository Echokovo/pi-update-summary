# pi-update-summary

**简体中文** | [English](README.en.md)

按需抓取所有待更新 [Pi](https://github.com/earendil-works/pi) 包（含 `pi` 本体）的变更日志，将完整来源写入本地临时目录，再让模型直接基于本地文件为你汇总更新内容与升级风险。

> 🔗 本插件已收录于 [**pi-share**](https://github.com/Echokovo/pi-share)（一套轻量、低成本的 Pi 配置方案）。

> [!IMPORTANT]
> 本仓库基于 [Michael Bøcker-Larsen](https://github.com/mblarsen) 的 [`mblarsen/pi-extensions`](https://github.com/mblarsen/pi-extensions)（[`@mblarsen/pi-update-changelog`](https://www.npmjs.com/package/@mblarsen/pi-update-changelog)）拆出维护，仅保留按需变更摘要能力。默认不注册 `package_changelog` 工具；其余核心实现沿用上游 MIT 协议。

## 效果预览

默认在对话记录中展示紧凑摘要（每个待更新包占两行），按 `Ctrl+O` 展开可查看仓库地址、每个来源文件大小、未命中的来源原因以及被跳过的包：

![/update-summary 折叠与展开视图对比](docs/assets/transcript-preview.png)

## 安装

从 Git 安装：

```bash
pi install git:github.com/Echokovo/pi-update-summary
pi install git:github.com/Echokovo/pi-update-summary@v0.3.0  # 锁定指定版本
```

或克隆到本地后以目录方式安装：

```bash
git clone git@github.com:Echokovo/pi-update-summary.git ~/pi-update-summary
pi install ~/pi-update-summary
```

## 用法

| 命令 | 说明 |
|---|---|
| `/update-summary [附加说明]` | 检查并抓取所有有待更新版本的包变更日志，交由模型基于本地文件汇总 |

`[附加说明]` 可选且自由输入，会作为额外要求追加到总结提示词末尾，并在对话记录中以 `📝` 行回显（Pi 执行扩展命令时不会自动把命令文本写入对话，因此由该行保留你的输入）：

```text
/update-summary                                   # 汇总全部待更新包及 pi 本体
/update-summary 顺便向我介绍 pi 1.10.0 的破坏性变更  # 同一份汇总 + 额外回答该问题
```

> 附加说明只用于细化总结口径，**不会**改变抓取范围；只有确实存在待更新版本的包才会生成本地文件。若要查询任意单个包/仓库，见下方 [可选 LLM 工具](#可选-llm-工具)。

## 工作机制与来源采集

- **npm 包**：并行采集 GitHub Releases（过滤掉早于已安装版本的发布）、`CHANGELOG.md`、已安装版本到最新版本之间的 commits，以及 npm README 中的 Changelog 段落；若上述均为空，依次回退至最近 commits 与完整 README。
- **git 安装包**：读取本地检出目录中的 `HEAD..FETCH_HEAD` 待更新 commits、最近 15 条 commits 与本地 `CHANGELOG.md`。
- **Pi 本体**：虽不在 `settings.json` 中声明，命令仍会拿当前运行版本与 npm 上的 `@earendil-works/pi-coding-agent` 比对；有新版时以 `pi` 展示，且仅采集 GitHub Releases（避免 monorepo 的 commit log 混入无关子包）。
- **GitHub API 限流与鉴权**：对 `api.github.com` 最多 3 路并发；遇到 `429` 或余量为 0 的 `403` 时，若 `Retry-After` / `x-ratelimit-reset` 不超过 1 分钟则等待重试一次，更长窗口直接标为 `rate limited by GitHub`。Token 按 `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token` 顺序读取，进程内只解析一次（执行 `gh auth login` 后需重启 Pi）。
- **完整落盘不截断**：每次运行在 `os.tmpdir()/pi/update-summary/<run-id>/` 下为每个包建子目录，按来源分别写入完整文件（`releases.md`、`changelog.md`、`commits.md`、`readme-changelog.md`、`recent-commits.md`、`readme.md`），模型直接读盘，不再重复联网。
- **会话命名与静默启动**：在新会话首次执行 `/update-summary` 时，会自动将会话命名为 `[YYMMDD] Update Summary`。扩展本身不增加启动更新提示（避免与 Pi 自带提示重复）；如想关掉 Pi 自带启动检查，可配置 `PI_SKIP_VERSION_CHECK=1` 或 `PI_OFFLINE=1`。

> [!TIP]
> 设置 `export PI_OFFLINE=1` 可关闭 Pi 启动时的自动包更新检查，改在需要时手动跑 `/update-summary`。

## 可选 LLM 工具

扩展内含 `package_changelog` 工具（按指定 npm 包名或 `owner/repo` 抓取变更记录与发布说明），**默认不注册**，避免每次对话请求白白携带未使用的工具定义。

如需常驻启用，在 `~/.pi/agent/settings.json` 中显式开启并重启 Pi：

```json
{
  "updateSummary": {
    "tool": true
  }
}
```

- `true` 或 `"always"`：注册工具。
- `false`、`"auto"`、`"off"` 或未配置：不注册。
- 当 `updateSummary` 未配置时仍兼容读取旧键 `updateChangelog`；无法识别的值会给出警告提示而非静默猜测。

## 开发与检查

```bash
npm ci
npm run check
```

`npm run check` 会依次运行类型检查（`tsc --noEmit`）、单元测试（`node --test`）以及 `npm pack --dry-run` 校验发布文件清单。

## 许可

MIT — 见 [LICENSE](LICENSE)。

## 相关生态

本插件是 [**pi-share**](https://github.com/Echokovo/pi-share) 配置方案的组成部分，配套自维护扩展如下：

| 仓库 | 说明 |
|---|---|
| [pi-share](https://github.com/Echokovo/pi-share) | 轻量、低成本的 Pi 主力配置方案（扩展清单、子代理、观测记忆与 500k 窗口策略） |
| [pi-ssh-tools](https://github.com/Echokovo/pi-ssh-tools) | 显式 `/ssh` 远程工具集（`ssh_read` / `ssh_write` / `ssh_edit` / `ssh_bash`） |
| [pi-ask-channel-reminder](https://github.com/Echokovo/pi-ask-channel-reminder) | `ask_user_question` 超时未答时通过 `pi-channels` 推送飞书/钉钉/企微提醒 |
| **pi-update-summary** | 当前仓库 — 按需抓取待更新包的变更日志并由模型汇总 |
| [pi-hide-hf](https://github.com/Echokovo/pi-hide-hf) | 有 `HF_TOKEN` 时自动隐藏 HuggingFace 模型 |
