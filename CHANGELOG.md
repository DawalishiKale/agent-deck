# Changelog

All notable changes to **Agent Deck** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

For upstream backend compatibility baselines and adaptation tracking, see [docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md).

## [Unreleased]

### Added
- Empty-input `Ctrl+C` and `Ctrl+D` exit shortcuts (with double-press confirmation when `--standalone` has active turns), `/q` alias, and bare `exit` / `quit` / `:q` prompt commands ([#1](https://github.com/DawalishiKale/agent-deck/issues/1)).
- Configurable mouse wheel scroll step (`AGENT_DECK_SCROLL_SPEED`, default `3` lines per notch) across conversation, `/btw`, and sidebar scroll views ([#4](https://github.com/DawalishiKale/agent-deck/issues/4)).
- Version tracking documentation ([docs/HARNESS_TRACKING.md](./docs/HARNESS_TRACKING.md)) and GitHub issue template for upstream harness updates.

### Changed
- Bottom status bar now splits left (path + context usage) and right (keybinding hints) without the 32% path cap; sidebar `ProjectFooter` wraps full long paths cleanly ([#3](https://github.com/DawalishiKale/agent-deck/issues/3)).
- Adapted Codex adapter to `codex-cli 0.178.0`: negotiates `experimentalApi` with fallback, uses `deferImages: true` on history preview, lazily decodes replayed/local/generated images, formats new `ThreadItem` variants (`subAgentActivity`, `webSearch`, `imageView`, `sleep`, `collabAgentToolCall`, `contextCompaction`), and preserves access policy on `thread/fork` ([#5](https://github.com/DawalishiKale/agent-deck/issues/5)).

### Fixed
- Fixed `/exit` alias on OpenCode tabs ([#1](https://github.com/DawalishiKale/agent-deck/issues/1)).
- Restored prompt textarea focus after clicking outside UI regions and on `Tab` / direct typing without dropping the first character ([#2](https://github.com/DawalishiKale/agent-deck/issues/2)).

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
