# Agent Deck

English | [简体中文](./README.zh.md)

A terminal client for AI coding agents (**Codex**, **Antigravity / AGY**, and **OpenCode**). Manage tabs across projects, detach from running turns through a background daemon, search native history across agents, and switch models, modes, and reasoning effort from one TUI.

> [!CAUTION]
> Agent Deck runs backend harnesses with full user permissions and auto-approves standard tool permission requests (`codex` with `danger-full-access` and `approvalPolicy: never`; `agy` with `--dangerously-skip-permissions --sandbox=false`). Launch it only in trusted project directories.

## Features

- **Multi-harness tabs**: Run `codex`, `agy`, and `opencode` side by side in independent tabs, each with its own working directory, draft text, image attachments, and backend session.
- **Persistent background service**: Tasks run inside a per-user Unix socket daemon (`deck service`). Detach with `Ctrl+X D`, `/detach`, or `Ctrl+Q`, then reconnect later with `deck -c` without interrupting active turns.
- **Cross-project history & project management**: Browse and filter native sessions across harnesses (`/session`), manage project folders (`/project`, `/new-project`, `/remove-project`), and safely clean or trash project directories with built-in directory protection.
- **Mid-turn steering, queueing & `/btw`**: Enqueue follow-up prompts while a turn is running, steer active turns natively across Codex, OpenCode, and AGY, or ask quick read-only side questions with `/btw` without interrupting or polluting the main conversation.
- **Chat-only rewind & branching**: Undo turns without reverting workspace files via double `Esc`, `/undo`, or `/rewind`, and `/redo` staged reverts in OpenCode.
- **Images, usage & sidebar panels**: Paste images from the clipboard (`Ctrl+V`) or attach local files (`/image <path>`), inspect account quotas (`/usage`, `/credits`), and view OpenCode context/MCP/plugin panels.

## Requirements

- **OS**: Linux (`x64` or `arm64`; requires Unix domain sockets and `flock` for background service mode)
- **Harnesses**: At least one supported CLI installed, authenticated, and available on `PATH`:
  - `codex`
  - `agy` (Antigravity CLI)
  - `opencode`
- **From source**: [Bun](https://bun.sh) 1.3+
- **Optional system tools**:
  - `wl-clipboard` (Wayland) or `xclip` (X11) — clipboard copy and image paste (`Ctrl+V`)
  - `gio` — move removed project directories to the system trash
  - `tmux` — required for AGY chat-only `/rewind` and `/undo`

## Installation

### Prebuilt Binary (Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/DawalishiKale/agent-deck/main/install.sh | bash
```

This downloads the latest release for your architecture, verifies its SHA-256 checksum, and installs `deck` to `~/.local/bin/deck`. Pass `--version <ver>` or `--dir <path>` to customize.

### From Source

```bash
git clone https://github.com/DawalishiKale/agent-deck.git
cd agent-deck
bun install
```

Run directly from the repository or symlink to `~/.local/bin`:

```bash
./deck
mkdir -p ~/.local/bin && ln -sf "$(pwd)/deck" ~/.local/bin/deck
```

## Usage

```bash
deck [--standalone] [-c|--continue] [codex|agy|opencode] [directory]
deck service status|start|stop|restart
deck --version
deck --help
```

Common invocations:

```bash
deck                          # Open in current directory using the background service
deck -c                       # Restore previous tabs, projects, and drafts
deck agy -c /path/to/project  # Resume the latest AGY session in a specific directory
deck codex ./my-repo          # Start a Codex tab in ./my-repo
deck --standalone             # Run without the background daemon (tasks stop on exit)
```

## Keybindings

| Shortcut | Action |
| --- | --- |
| `Ctrl+P` | Command palette |
| `F1` | Search keybindings |
| `Alt+J` / `Alt+K` | Next / previous tab |
| `Ctrl+N` / `Ctrl+W` | New tab / close tab |
| `Ctrl+X R` | Reopen closed tab |
| `Ctrl+X H` | Switch harness |
| `Ctrl+X L` / `Ctrl+R` | Switch session / rename current session |
| `Ctrl+X M` | Switch model |
| `Ctrl+X A` / `Shift+Tab` | Select or cycle agent / mode |
| `Ctrl+T` | Cycle reasoning effort |
| `Ctrl+X F` / `Ctrl+X G` | Search conversation / timeline |
| `Ctrl+X P` | Backend commands & extensions |
| `Ctrl+V` / `Ctrl+X I` | Paste image or text / preview attached image |
| `Esc` (×2) | Stop active turn (when running) or chat-only rewind (when input is empty) |
| `Ctrl+X D` / `Ctrl+C` / `Ctrl+D` / `Ctrl+Q` | Detach from background service / clear input or quit on empty input |

## Slash Commands

Type `/` for live command completion or `@` anywhere in the prompt to mention workspace files, directories, and skills:

- **Navigation**: `/harness`, `/session [codex|agy|opencode|all] [query]`, `/project`, `/tabs`, `/new`, `/rename [title]`, `/clear`, `/reopen`
- **Project & session management**: `/new-project [path]`, `/remove-project`, `/delete-session`
- **Model & display**: `/model [name]`, `/mode [mode]`, `/effort [level]`, `/think [on|off]`, `/tools`, `/mcp`, `/skills`, `/context`, `/compact`
- **History & recovery**: `/btw [question]`, `/resume`, `/undo`, `/rewind [query]`, `/redo`, `/reload`
- **Quotas & lifecycle**: `/usage`, `/quota`, `/credits`, `/detach`, `/restart`, `/exit`, `/q` (or type `exit` / `quit` / `:q`)

## Configuration

| Environment Variable | Purpose |
| --- | --- |
| `AGENT_DECK_PROTECTED_DIRS` | Colon-separated list of additional directories blocked from project trashing (supports `~/`), e.g. `~/Workspace:~/dotfiles` |
| `AGENT_DECK_SCROLL_SPEED` | Lines scrolled per mouse wheel notch (1–10, default `3`) |
| `AGY_APP_DATA_DIR` | Override the default AGY data directory (`~/.gemini/antigravity-cli`) |
| `XDG_RUNTIME_DIR` | Socket and restart snapshot location (defaults to `/tmp/agent-deck-<uid>` for the service socket) |
| `XDG_STATE_HOME` | Persisted workspace and hidden project list (`~/.local/state/agent-deck`) |
| `XDG_CACHE_HOME` | Local session preview cache (`~/.cache/agent-deck`) |

## Development

```bash
bun run check   # TypeScript type checking (tsc --noEmit)
bun test        # Run the unit and TUI test suite
bun run build   # Compile standalone Linux binary to dist/deck
```

See [AGENTS.md](./AGENTS.md) for the codebase layout and contributor conventions, [CHANGELOG.md](./CHANGELOG.md) for release notes, and [docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md) for verified upstream harness versions and adaptation tracking.

## License

[MIT](./LICENSE)
