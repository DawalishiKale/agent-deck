import { oneLine } from './history'

// AGY 1.5 exposes chat-only rewind in its TUI, not over ACP. Never send a
// slash command here: native /rewind and /undo can also restore files.
export function selectedPrompt(screen: string) {
  const header = 'Rewind Conversation (chat only)\nWorkspace and artifact files are left untouched.\n'
  const start = screen.lastIndexOf(header)
  const end = screen.lastIndexOf('Keyboard: ↑/↓ Navigate  enter Select  esc Cancel')
  if (start < 0 || end <= start || screen.slice(end).trim().split('\n').filter(Boolean).length > 2) return
  const menu = screen.slice(start + header.length, end)
  const selected = [...menu.matchAll(/^> (.+)$/gm)]
  if (selected.length !== 1) return
  return { text: oneLine(selected[0][1]), row: menu.slice(0, selected[0].index).split('\n').length }
}

export async function agyRewind(cwd: string, id: string, tail: string[], signal: AbortSignal, onCommit: () => void) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) || !tail.length) throw Error('AGY 回退位置无效')
  if (!Bun.which('tmux')) throw Error('AGY 回退需要 tmux')
  const socket = 'deck-rewind-' + crypto.randomUUID()
  const tmux = async (...args: string[]) => {
    if (args[0] !== 'kill-server') signal.throwIfAborted()
    const child = Bun.spawn(['tmux', '-L', socket, '-f', '/dev/null', ...args], {
      cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 3000,
    })
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()])
    if (code) throw Error('AGY 原生回退窗口未就绪')
    return out.trimEnd()
  }
  const waitFor = async (check: (screen: string) => boolean, timeout: number, error: string) => {
    const until = Date.now() + timeout
    do {
      await Bun.sleep(80)
      const screen = await tmux('capture-pane', '-p')
      if (check(screen)) return screen
    } while (Date.now() < until)
    throw Error(error)
  }
  try {
    // A private server avoids modifying the user's tmux sessions or bindings.
    await tmux('new-session', '-d', '-x', '160', '-y', '90', 'agy', '-r', id)
    // Cached history and the status line can appear before key handling starts.
    // Only retry Esc from the idle composer. Enter is never retried.
    const until = Date.now() + 18000
    let previous: NonNullable<ReturnType<typeof selectedPrompt>>
    let retryEsc = 0
    for (;;) {
      await Bun.sleep(100)
      const screen = await tmux('capture-pane', '-p')
      const selected = selectedPrompt(screen)
      if (selected?.text === '(current)') { previous = selected; break }
      if (Date.now() >= until) throw Error('未进入 AGY 仅对话回退菜单，请检查登录和目录信任')
      if (Date.now() < retryEsc || !/^\? for shortcuts\s+.+ · .+/.test(screen.split('\n').at(-1) ?? '')) continue
      await tmux('send-keys', 'Escape')
      await Bun.sleep(150)
      await tmux('send-keys', 'Escape')
      retryEsc = Date.now() + 550
    }
    for (const text of tail) {
      const expected = oneLine(text)
      if (!expected || expected === '(current)') throw Error('无法核实 AGY 提问位置')
      await tmux('send-keys', 'Up')
      const screen = await waitFor(s => {
        const selected = selectedPrompt(s)
        if (!selected || selected.row === previous.row && selected.text === previous.text) return false
        const row = selected.text
        return row === expected || row.endsWith('...') && row.length > 6 && expected.startsWith(row.slice(0, -3))
      }, 1200, 'AGY 提问与原生列表不一致，请重开会话后再试')
      previous = selectedPrompt(screen)!
    }
    signal.throwIfAborted()
    onCommit()
    await tmux('send-keys', 'Enter')
    await waitFor(s => !s.includes('Rewind Conversation (chat only)'), 8000, 'AGY 回退结果待核实，请重新打开会话')
  } finally { await tmux('kill-server').catch(() => {}) }
}
