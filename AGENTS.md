# Agent Deck

Multi-harness terminal client (Codex, Antigravity/AGY, OpenCode) built with Bun, TypeScript, SolidJS, and OpenTUI.

## Commands

- `bun run start` — run the TUI directly
- `bun run check` — run TypeScript type checking (`tsc --noEmit`)
- `bun test` — run the test suite (`test/deck.test.tsx`, `test/service.test.ts`, `test/adapters.test.ts`, `test/btw.test.tsx`)
- `bun run build` — compile standalone Linux binary to `dist/deck` (`--archive` produces a `.tar.gz`)

## Layout

- `src/main.tsx` — CLI entrypoint, flags, workspace restore, and OpenTUI render setup
- `src/app.tsx` / `src/view.tsx` / `src/palette.tsx` — TUI state, keybindings, layout, and command palette
- `src/session.ts` / `src/rpc.ts` / `src/adapters/` — harness session lifecycle, JSON-RPC / ACP transport, per-harness adapters (`codex`, `agy`, `opencode`), and `/btw` side questions
- `src/service-host.ts` / `src/service-client.ts` / `src/service-session.ts` / `src/service-wire.ts` — background daemon over Unix domain socket
- `src/opencode-api.ts` / `src/opencode-panels.ts` / `src/opencode-sidebar.tsx` — OpenCode service API, SSE events, and sidebar panels
- `src/history.ts` / `src/manage.ts` / `src/restart.ts` — session catalog, local AGY title overrides, project safety checks, and workspace snapshots
- `src/mcp.ts` / `src/mentions.ts` — cross-harness `/mcp` status inspection and cursor-aware `@` mention file/skill autocomplete
- `src/quota.ts` / `src/quota-monitor.ts` / `src/images.ts` / `src/agy-rewind.ts` — quotas, image attachments, and AGY rewind
- `CHANGELOG.md` / `docs/HARNESS_TRACKING.md` / `.github/ISSUE_TEMPLATE/harness-update.yml` — release history and upstream harness compatibility tracking

## Conventions

- Keep tests green with `bun run check && bun test` before finishing changes.
- Do not hardcode personal directories, usernames, or machine-specific paths in `src/` or `test/`.
- For safety checks in `src/manage.ts`, extra protected paths should come from `AGENT_DECK_PROTECTED_DIRS`, not hardcoded personal folders.
