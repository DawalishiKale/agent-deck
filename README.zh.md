# Agent Deck

[English](./README.md) | 简体中文

面向 AI 编程代理（**Codex**、**Antigravity / AGY** 与 **OpenCode**）的终端客户端。在一个 TUI 中管理跨项目标签页，通过本地后台守护进程保持任务持续运行，跨代理检索原生会话历史，并统一切换模型、模式与思考强度。

> [!CAUTION]
> Agent Deck 以当前用户完整权限运行后端，并自动同意常规工具权限请求（`codex` 使用 `danger-full-access` 与 `approvalPolicy: never`；`agy` 使用 `--dangerously-skip-permissions --sandbox=false`）。请仅在可信项目目录中启动。

## 核心能力

- **多后端标签页**：在独立标签中同时运行 `codex`、`agy` 与 `opencode`，每个标签维护各自的工作目录、文字草稿、图片附件与后端会话。
- **后台守护进程**：任务托管在按用户隔离的 Unix Socket 服务（`deck service`）中。按 `Ctrl+X D`、`/detach` 或 `Ctrl+Q` 退出前端时任务继续执行，随后可用 `deck -c` 重新接管。
- **跨项目历史与目录管理**：按项目或跨项目搜索各后端原生会话（`/session`），浏览与管理项目目录（`/project`、`/new-project`、`/remove-project`），并在内置目录保护机制下清理 Git 仓库或移入回收站。
- **生成中排队、中途转向与 `/btw`**：支持在任务执行期间排队追加后续指令、调用各后端原生机制中途转向（steer），或通过 `/btw` 在不打断且不污染主对话的前提下发起临时旁路提问。
- **仅对话回退与重做**：输入为空时双击 `Esc` 或运行 `/undo`、`/rewind` 撤回选定提问及后续对话并保留工作区文件；OpenCode 支持在重新发送前通过 `/redo` 恢复。
- **图片、额度与侧栏面板**：支持 `Ctrl+V` 剪贴板粘贴图片与 `/image <路径>` 附加本地图片，支持 `/usage`、`/credits` 查看账户额度，并在 OpenCode 会话中展示上下文、MCP 与可选插件面板。

## 环境要求

- **操作系统**：Linux（`x64` 或 `arm64`；后台服务模式依赖 Unix Domain Socket 与 `flock`）
- **后端 CLI**：至少安装并登录以下任意一个 CLI，且可在 `PATH` 中调用：
  - `codex`
  - `agy`（Antigravity CLI）
  - `opencode`
- **源码运行 / 构建**：[Bun](https://bun.sh) 1.3+
- **可选系统工具**：
  - `wl-clipboard`（Wayland）或 `xclip`（X11）— 剪贴板复制与图片粘贴（`Ctrl+V`）
  - `gio` — 将移除的项目目录移至系统回收站
  - `tmux` — AGY 仅对话回退（`/rewind`、`/undo`）所需

## 安装

### 预编译单文件二进制（Linux）

```bash
curl -fsSL https://raw.githubusercontent.com/DawalishiKale/agent-deck/main/install.sh | bash
```

脚本会按 CPU 架构下载最新 Release、校验 SHA-256 并将 `deck` 安装到 `~/.local/bin/deck`。支持通过 `--version <版本>` 或 `--dir <目录>` 自定义。

### 从源码运行

```bash
git clone https://github.com/DawalishiKale/agent-deck.git
cd agent-deck
bun install
```

直接运行或链接到 `~/.local/bin`：

```bash
./deck
mkdir -p ~/.local/bin && ln -sf "$(pwd)/deck" ~/.local/bin/deck
```

## 基本用法

```bash
deck [--standalone] [-c|--continue] [codex|agy|opencode] [directory]
deck service status|start|stop|restart
deck --version
deck --help
```

常用命令示例：

```bash
deck                          # 在当前目录启动并连接后台服务
deck -c                       # 恢复上次退出的标签、项目与草稿
deck agy -c /path/to/project  # 继续指定目录中最近的 AGY 会话
deck codex ./my-repo          # 在 ./my-repo 打开 Codex 标签
deck --standalone             # 独立运行，关闭终端时结束本地任务
```

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+P` | 打开命令面板 |
| `F1` | 搜索快捷键 |
| `Alt+J` / `Alt+K` | 下一个 / 上一个标签页 |
| `Ctrl+N` / `Ctrl+W` | 新建 / 关闭标签页 |
| `Ctrl+X R` | 恢复已关闭的标签页 |
| `Ctrl+X H` | 切换 Harness |
| `Ctrl+X L` / `Ctrl+R` | 切换会话 / 重命名当前会话 |
| `Ctrl+X M` | 切换模型 |
| `Ctrl+X A` / `Shift+Tab` | 选择或轮换 Agent / 模式 |
| `Ctrl+T` | 切换思考强度 |
| `Ctrl+X F` / `Ctrl+X G` | 查找会话内容 / 会话时间线 |
| `Ctrl+X P` | 查看后端命令与扩展 |
| `Ctrl+V` / `Ctrl+X I` | 粘贴图片或文本 / 放大预览附件图片 |
| `Esc`（双击） | 任务运行中强制停止；输入为空时进入仅对话回退 |
| `Ctrl+X D` / `Ctrl+C` / `Ctrl+D` / `Ctrl+Q` | 从后台服务分离 / 清空输入或空输入时退出前端 |

## 斜杠命令

在输入框输入 `/` 可实时补全命令，在任意位置输入 `@` 可补全工作区文件、目录与技能：

- **导航与标签**：`/harness`、`/session [codex|agy|opencode|all] [关键词]`、`/project`、`/tabs`、`/new`、`/rename [标题]`、`/clear`、`/reopen`
- **项目与会话管理**：`/new-project [路径]`、`/remove-project`、`/delete-session`
- **模型与显示**：`/model [名称]`、`/mode [模式]`、`/effort [强度]`、`/think [on|off]`、`/tools`、`/mcp`、`/skills`、`/context`、`/compact`
- **历史与旁路**：`/btw [问题]`、`/resume`、`/undo`、`/rewind [关键词]`、`/redo`、`/reload`
- **额度与生命周期**：`/usage`、`/quota`、`/credits`、`/detach`、`/restart`、`/exit`、`/q`（或直接输入 `exit` / `quit` / `:q`）

## 环境变量

| 环境变量 | 说明 |
| --- | --- |
| `AGENT_DECK_PROTECTED_DIRS` | 冒号分隔的额外受保护目录（禁止移入回收站，支持 `~/`），例如 `~/Workspace:~/dotfiles` |
| `AGENT_DECK_SCROLL_SPEED` | 鼠标滚轮每格滚动行数（1–10，默认 `3`） |
| `AGY_APP_DATA_DIR` | 自定义 AGY 数据目录（默认 `~/.gemini/antigravity-cli`） |
| `XDG_RUNTIME_DIR` | 后台服务 Socket 与重启快照目录（Socket 默认回退到 `/tmp/agent-deck-<uid>`） |
| `XDG_STATE_HOME` | 工作区快照与隐藏项目列表目录（默认 `~/.local/state/agent-deck`） |
| `XDG_CACHE_HOME` | 本地会话预览缓存目录（默认 `~/.cache/agent-deck`） |

## 开发与构建

```bash
bun run check   # TypeScript 类型检查 (tsc --noEmit)
bun test        # 运行单元测试与 TUI 测试套件
bun run build   # 编译独立 Linux 二进制到 dist/deck
```

代码目录与开发约定见 [AGENTS.md](./AGENTS.md)，版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)，上游 Harness 版本基线与适配跟踪流程见 [docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md)。

## 许可证

[MIT](./LICENSE)
