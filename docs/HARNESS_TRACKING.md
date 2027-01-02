# Harness Version Tracking & Issue Workflow

Agent Deck 依赖三个上游 AI 编程代理（**Codex**、**Antigravity / AGY**、**OpenCode**）的本地协议与 CLI 行为。本文档用于：
1. 记录当前已验证兼容的上游版本基线与对应适配代码位置；
2. 定期检查上游更新与协议变化；
3. 按统一格式提交 GitHub Issue 跟踪适配并在发版时同步更新 [CHANGELOG.md](../CHANGELOG.md)。

---

## 1. 当前适配基线（Compatibility Matrix）

| Harness | 已验证版本 | 对接方式 / 协议 | 关键适配文件 |
| --- | --- | --- | --- |
| **Codex** | `codex-cli 0.178.0` | `codex app-server` (JSON-RPC stdio, `experimentalApi`) + `codex exec --ephemeral` (`/btw`) | [src/adapters/codex.ts](../src/adapters/codex.ts), [src/rpc.ts](../src/rpc.ts), [src/quota.ts](../src/quota.ts), [src/manage.ts](../src/manage.ts) |
| **Antigravity (AGY)** | `1.6.7` | `agy acp` (ACP JSON-RPC stdio) + `agy -p` (`/btw` / `/credits`) + `agy usage --json` + `tmux` (`/rewind`) | [src/adapters/agy.ts](../src/adapters/agy.ts), [src/adapters/acp.ts](../src/adapters/acp.ts), [src/agy-rewind.ts](../src/agy-rewind.ts), [src/quota.ts](../src/quota.ts), [src/manage.ts](../src/manage.ts) |
| **OpenCode** | `v2.5.1` | `opencode acp` (ACP JSON-RPC stdio) + `@opencode/client` HTTP/SSE (`session/:id/generate`, `revert`, `fork`, `steer`) | [src/adapters/opencode.ts](../src/adapters/opencode.ts), [src/opencode-api.ts](../src/opencode-api.ts), [src/opencode-panels.ts](../src/opencode-panels.ts), [src/opencode-sidebar.tsx](../src/opencode-sidebar.tsx), [package.json](../package.json) |

---

## 2. 上游更新检查清单

每次升级本机 CLI 或准备发布新版本前，可以按下面命令快速核对版本与协议变化：

```bash
# 1) 查看当前本机安装的上游版本
codex --version
agy --version
opencode --version

# 2) 检查各上游的变更日志 / 协议定义
agy changelog | head -n 60
codex app-server generate-ts --out /tmp/codex-ts-protocol
# 对比 Codex 两个版本之间 app-server 对外 TS 协议变动（替换版本号即可）：
gh api repos/openai/codex/compare/rust-v0.177.3...rust-v0.178.0 \
  --jq '.files[] | select(.filename | startswith("codex-rs/app-server-protocol/schema/typescript/")) | "\(.status) \(.filename)"'
# OpenCode 可对照 GitHub Releases（https://github.com/anomalyco/opencode/releases）或升级 @opencode/client 版本
```

重点关注以下容易影响适配的变更点：
- **Codex**：`thread/*`、`turn/*`（含 `turn/steer`、`turn/revert`）、`account/rateLimits/*`、`codex exec --ephemeral` 参数与权限策略字段。
- **AGY**：`agy acp` 事件与 `session/prompt` 返回值、`transcript.jsonl` 结构（图片与 `ERROR_MESSAGE`）、`agy -p --output-format stream-json` 字段、`agy conversations clean` 输出格式、原生 TUI 回退菜单文案（影响 [src/agy-rewind.ts](../src/agy-rewind.ts)）。
- **OpenCode**：`@opencode/client` 版本与服务发现接口、`/api/session/:id/*`（`generate`、`prompt` steer、`revert/*`、`fork`）、SSE 事件名与可选插件 RPC。

---

## 3. 发现上游更新后如何提 Issue

### 方式 A：在 GitHub 网页提交
在仓库 **Issues -> New issue** 中选择 **Harness Upstream Update** 模板（定义见 [.github/ISSUE_TEMPLATE/harness-update.yml](../.github/ISSUE_TEMPLATE/harness-update.yml)）。

### 方式 B：用 `gh` CLI 一键创建
直接把下面模板里的版本号和变更点填好执行：

```bash
gh issue create --repo DawalishiKale/agent-deck \
  --title "chore(adapter): adapt to <codex|agy|opencode> <new-version>" \
  --label "harness-update" \
  --body "$(cat <<'EOF'
## Upstream Release
- **Harness**: <Codex / AGY / OpenCode>
- **Previous baseline**: <old-version>
- **Target version**: <new-version>
- **Release / Changelog link**: <url-or-cli-output>

## What Changed Upstream
- [ ] Protocol / RPC / HTTP API changes:
- [ ] CLI flags or output format changes:
- [ ] New capabilities we can adopt (e.g. native `/btw`, new events, config options):

## Affected Files
- `src/adapters/...`
- `test/...`

## Adaptation Checklist
- [ ] Update adapter / client code and dependencies (if `@opencode/client` bumped)
- [ ] Add or update unit tests (`bun run check && bun test`)
- [ ] Verify against live local CLI
- [ ] Update compatibility baseline in `docs/HARNESS_TRACKING.md` and entry in `CHANGELOG.md`
EOF
)"
```

提交适配 PR / Commit 时，在提交信息正文写 `Closes #<issue编号>`，推送到 `main` 后会自动关闭对应 Issue。

---

## 4. 上游适配记录（Adaptation Log）

| 日期 | Agent Deck 版本 | Harness 与版本变化 | 适配内容 | 关联 Issue / Commit |
| --- | --- | --- | --- | --- |
| 2026-12-14 | `v0.2.0` | Codex `0.177.3` / AGY `1.5.32` / OpenCode `v2.5.1` | 建立初始三端适配基线：拆出 `src/adapters/`、支持三端 `/btw`（OpenCode 禁调工具提示、AGY 临时会话自动清理）、修复 AGY 末尾 `ERROR_MESSAGE` 静默丢失 | `a7c4f2c` |
| 2026-12-14 | `v0.2.1` | AGY `1.5.32` | 为 `agy usage --json` 与 `agy -p /credits` 补 30s 超时与退出子进程清理；服务状态上报版本便于升级核对 | `2466ba0` |
| 2026-12-16 | `Unreleased` (`v0.2.2`) | OpenCode `v2.5.1` 交互对齐 | 对齐 OpenCode 退出键位与命令（空输入 `Ctrl+C`/`Ctrl+D`、`/exit`、`/q`、`exit`/`quit`/`:q`）及每格 3 行滚轮步长 | [#1](https://github.com/DawalishiKale/agent-deck/issues/1), [#2](https://github.com/DawalishiKale/agent-deck/issues/2), [#3](https://github.com/DawalishiKale/agent-deck/issues/3), [#4](https://github.com/DawalishiKale/agent-deck/issues/4) (`0ba8101`) |
| 2026-12-16 | `Unreleased` (`v0.2.2`) | Codex `0.177.3 -> 0.178.0` | 启用 `experimentalApi` 协商（老版本自动回退）、历史预览传 `deferImages: true`、历史图片改为按需懒解码（含 `localImage` / `savedPath` / `imageRef`）、补齐 `subAgentActivity` / `webSearch` / `imageView` / `sleep` / `collabAgentToolCall` / `contextCompaction` 渲染，并在 `thread/fork` 显式保留权限策略 | [#5](https://github.com/DawalishiKale/agent-deck/issues/5) |
| 2027-01-02 | `Unreleased` (`v0.2.2`) | AGY `1.5.32 -> 1.6.7` | 核验 `agy 1.6.7` 的 ACP 协议与 CLI 输出（`agy usage --json`、`agy -p /credits`、`agy conversations clean`、`/btw` 无头会话清理），验证同进程重复 `session/load` 原地同步与后台任务 `transcript.jsonl` 状态机；重构尾读、后台任务非阻塞态、进程组保护与 `handoff` 清理。ACP 原生 `session/fork`（`messageId` + `_meta.jetbrains.air.fork`）已确认为可用能力，待后续单开功能项接入 | [#14](https://github.com/DawalishiKale/agent-deck/issues/14), [#16](https://github.com/DawalishiKale/agent-deck/issues/16), [#17](https://github.com/DawalishiKale/agent-deck/issues/17), [#18](https://github.com/DawalishiKale/agent-deck/issues/18), [#19](https://github.com/DawalishiKale/agent-deck/issues/19), [#20](https://github.com/DawalishiKale/agent-deck/issues/20), [#21](https://github.com/DawalishiKale/agent-deck/issues/21) |
