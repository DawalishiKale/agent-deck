# Changelog

All notable changes to **Agent Deck** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

For upstream backend compatibility baselines and adaptation tracking, see [docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md).

## [Unreleased]

### Added
- Empty-input `Ctrl+C` and `Ctrl+D` exit shortcuts (with double-press confirmation when `--standalone` has active turns), `/q` alias, and bare `exit` / `quit` / `:q` prompt commands ([#1](https://github.com/DawalishiKale/agent-deck/issues/1)).
- Configurable mouse wheel scroll step (`AGENT_DECK_SCROLL_SPEED`, default `3` lines per notch) across conversation, `/btw`, and sidebar scroll views ([#4](https://github.com/DawalishiKale/agent-deck/issues/4)).
- Quick session rename via `Ctrl+R` and `/rename [title]` with OpenCode `PATCH /api/session/:id`, Codex `thread/name/set`, and AGY local title override persistence ([#6](https://github.com/DawalishiKale/agent-deck/issues/6)).
- Built-in `/mcp` status viewer across OpenCode, Codex, and AGY local MCP inventory ([#7](https://github.com/DawalishiKale/agent-deck/issues/7)).
- Cursor-aware `@` mention autocomplete for gitignore-aware workspace files, directories, and skills anywhere in the prompt ([#9](https://github.com/DawalishiKale/agent-deck/issues/9)).
- Version tracking documentation ([docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md)) and GitHub issue template for upstream harness updates.

### Changed
- Bottom status bar now splits left (path + context usage) and right (keybinding hints) without the 32% path cap; sidebar `ProjectFooter` wraps full long paths cleanly ([#3](https://github.com/DawalishiKale/agent-deck/issues/3)).
- Adapted Codex adapter to `codex-cli 0.178.0`: negotiates `experimentalApi` with fallback, uses `deferImages: true` on history preview, lazily decodes replayed/local/generated images, formats new `ThreadItem` variants (`subAgentActivity`, `webSearch`, `imageView`, `sleep`, `collabAgentToolCall`, `contextCompaction`), and preserves access policy on `thread/fork` ([#5](https://github.com/DawalishiKale/agent-deck/issues/5)).
- Verified and adapted AGY baseline to `agy 1.6.7` (`agy acp` in-place `session/load`, CLI JSON outputs, and headless `/btw` lifecycle) ([#19](https://github.com/DawalishiKale/agent-deck/issues/19)).
- Redesigned top tab bar with stronger active/inactive contrast, harness color badges, ellipsis truncation, non-selectable text, and clickable per-tab `×` close buttons ([#8](https://github.com/DawalishiKale/agent-deck/issues/8)).

### Fixed
- Fixed `/exit` alias on OpenCode tabs ([#1](https://github.com/DawalishiKale/agent-deck/issues/1)).
- Restored prompt textarea focus after clicking outside UI regions and on `Tab` / direct typing without dropping the first character ([#2](https://github.com/DawalishiKale/agent-deck/issues/2)).
- Raised AGY quota refresh timeouts, added bounded exponential retry on transient failures, distinguished timeout vs failure messages, and enabled click-to-retry in the sidebar ([#10](https://github.com/DawalishiKale/agent-deck/issues/10)).
- Stopped AGY's own `transcript.jsonl` writes during active turns from falsely triggering `外部已更新 · /reload 同步` or masking stall indicators, and surfaced upstream retry hints instead ([#11](https://github.com/DawalishiKale/agent-deck/issues/11)).
- Handled transient `ECONNRESET`/`EPIPE` and stopping handshake errors during `deck service restart` handover ([#12](https://github.com/DawalishiKale/agent-deck/issues/12)).
- Percent-encoded non-ASCII characters and spaces in Markdown `file://` and `http(s)://` link targets so OSC 8 hyperlinks open reliably via `Ctrl+Shift+Click` in strict terminals like Kitty ([#13](https://github.com/DawalishiKale/agent-deck/issues/13)).
- Unlocked normal `Enter` input via concurrent prompt handoff when AGY finishes replying while background tasks remain running, and cleaned up handoff `generationStartedAt` resets and superseded RPC/IPC pending promises ([#14](https://github.com/DawalishiKale/agent-deck/issues/14), [#20](https://github.com/DawalishiKale/agent-deck/issues/20)).
- Fixed narrow-pane footer truncation of mixed CJK/ASCII `generationStatus` using `Bun.stringWidth` progressive degradation ([#15](https://github.com/DawalishiKale/agent-deck/issues/15)).
- Guarded background task process groups on close, `/reload`, force-stop, and daemon idle reaping, and replaced destructive idle AGY transcript reloads with rate-limited in-place `session/load` sync ([#16](https://github.com/DawalishiKale/agent-deck/issues/16), [#18](https://github.com/DawalishiKale/agent-deck/issues/18)).
- Replaced synchronous full-file `transcript.jsonl` reads in `agyTrailingError()` with a UTF-8-safe tail-chunk reader and made AGY replay image hydration asynchronous ([#17](https://github.com/DawalishiKale/agent-deck/issues/17)).
- Scoped `checkStale()` tool detection to the current turn and recognized `cancelled`/`aborted`/`declined` as terminal tool statuses across `Session`, `ToolRow`, and `ToolGroup` ([#21](https://github.com/DawalishiKale/agent-deck/issues/21)).

## [0.2.1] - 2026-12-14

### Added
- Wayland clipboard support (`wl-copy` / `wl-paste`) alongside X11 `xclip` and OSC 52 fallback.
- Background daemon version reporting (`deck service status`) and mismatch warning in the TUI when frontend and daemon versions differ.
- Standard `file://` OSC 7 terminal CWD reporting for non-Kitty terminals while keeping `kitty-shell-cwd://` for Kitty.

### Fixed
- Resolved symlinks via `realpathSync` in `isProtectedDirectory` to prevent symlink bypasses when trashing project directories.
- Added a 30s timeout and `finally` process cleanup to AGY quota/credits CLI queries.

## [0.2.0] - 2026-12-14

### Added
- Initial open-source release with standalone Linux (`x64` / `arm64`) binary builds, `install.sh`, and GitHub Actions CI/Release workflows.
- Unified multi-tab TUI and per-user Unix socket background daemon supporting **Codex**, **Antigravity (AGY)**, and **OpenCode** (`src/adapters/`).
- Cross-harness `/btw` side questions with automatic temporary session cleanup for AGY, mid-turn queueing & steering, chat-only rewind, image attachments, and quota monitoring.

### Verified Harness Baseline
- Codex CLI: `0.177.3`
- Antigravity (AGY): `1.5.32`
- OpenCode: `v2.5.1`
