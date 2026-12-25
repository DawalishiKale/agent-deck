import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { locationQuery, openCodeAPI } from './opencode-api'
import { Rpc, type Harness, type Payload } from './rpc'
import type { Session } from './session'

export type McpItem = { name: string; status: string; detail?: string; tools?: string[] }
export type McpReport = { items: McpItem[]; note?: string; error?: string }

export function agyMcpDir() {
  const root = process.env.AGY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli')
  return join(root, 'mcp')
}

export async function readAgyLocalMcp(): Promise<McpReport> {
  const dir = agyMcpDir()
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { items: [], note: '未检测到本地 AGY MCP 清单 · 请在原生 agy 中运行 /mcp 管理' }
    return { items: [], error: `无法读取 AGY MCP 目录：${e instanceof Error ? e.message : String(e)}` }
  }
  const servers = entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => a.localeCompare(b))
  const items: McpItem[] = []
  for (const name of servers) {
    const files = await readdir(join(dir, name)).catch(() => [] as string[])
    const tools = files.filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort((a, b) => a.localeCompare(b))
    const hasGuide = files.includes('instructions.md')
    const preview = tools.slice(0, 5).join(', ') + (tools.length > 5 ? ` …+${tools.length - 5}` : '')
    items.push({
      name,
      status: `${tools.length} 工具${hasGuide ? ' · 含说明' : ''}`,
      tools,
      detail: preview || undefined,
    })
  }
  return {
    items,
    note: items.length
      ? 'AGY 本地只读清单 · 认证或管理请运行原生 agy'
      : '本地 AGY MCP 目录为空 · 请在原生 agy 中运行 /mcp 添加',
  }
}

export async function inspectMcp(
  tab: Pick<Session, 'harness' | 'cwd' | 'state'>,
  signal: AbortSignal,
  options: { force?: boolean; createRpc?: (h: Harness, cwd: string) => Rpc } = {},
): Promise<McpReport> {
  if (tab.harness === 'agy') return readAgyLocalMcp()

  if (tab.harness === 'opencode') {
    const api = await openCodeAPI(signal)
    const res = await api('mcp' + locationQuery(tab.cwd))
    const rows: Payload[] = Array.isArray(res?.data) ? res.data : []
    const items: McpItem[] = rows.map(m => {
      const raw = String(m?.status?.status ?? 'unknown')
      const status = raw ? raw[0].toUpperCase() + raw.slice(1) : 'Unknown'
      const detail = typeof m?.status?.error === 'string' && m.status.error ? m.status.error : undefined
      return { name: String(m?.name ?? ''), status, detail }
    }).filter(i => i.name)
    return {
      items,
      note: items.length ? 'OpenCode 实时 MCP 状态' : '当前项目未配置 OpenCode MCP 服务器',
    }
  }

  // Codex: reuse live panel cache unless explicit refresh requested, otherwise query mcpServerStatus/list.
  const cached = tab.state.panels.MCP
  if (!options.force && cached?.length && cached[0] !== '暂不可用') {
    const items = cached.map(row => {
      const [name, rest] = row.split(' · ')
      return { name: name.trim(), status: rest?.trim() || 'configured' }
    })
    return { items, note: 'Codex 当前会话 MCP 状态 · Enter 刷新' }
  }

  const rpc = (options.createRpc ?? ((h, cwd) => new Rpc(h, cwd)))('codex', tab.cwd)
  const stop = () => rpc.close()
  signal.addEventListener('abort', stop, { once: true })
  try {
    await rpc.init()
    const params: Payload = tab.state.id ? { threadId: tab.state.id } : {}
    const res = await rpc.call('mcpServerStatus/list', params, 12000)
    const rows: Payload[] = Array.isArray(res?.data) ? res.data : []
    const items: McpItem[] = rows.map(d => {
      const toolNames = Object.keys(d?.tools ?? {})
      const preview = toolNames.slice(0, 5).join(', ') + (toolNames.length > 5 ? ` …+${toolNames.length - 5}` : '')
      return {
        name: String(d?.name ?? ''),
        status: `${toolNames.length} tools`,
        tools: toolNames,
        detail: preview || undefined,
      }
    }).filter(i => i.name)
    return {
      items,
      note: items.length ? 'Codex 实时 MCP 状态' : '未检测到 Codex MCP 服务器',
    }
  } finally {
    signal.removeEventListener('abort', stop)
    rpc.close()
  }
}
