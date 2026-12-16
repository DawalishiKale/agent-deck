import { oneLine } from './history'
import { locationQuery, openCodeAPI } from './opencode-api'
import { Rpc, type Harness, type Payload } from './rpc'

export type NativeCommand = { name: string; description: string; path?: string }

export function nativeCommands(items: Payload[], codex = false): NativeCommand[] {
  const result = new Map<string, NativeCommand>()
  for (const item of items) {
    const name = item.name ?? item.id
    if (!name || item.enabled === false || result.has(name)) continue
    result.set(name, { name, description: oneLine(item.description ?? ''), path: codex ? item.path : undefined })
  }
  return [...result.values()]
}

// Discover commands without submitting a prompt or replacing the active tab.
export async function discoverCommands(harness: Harness, cwd: string, signal: AbortSignal) {
  if (harness === 'opencode') {
    const api = await openCodeAPI(signal), query = locationQuery(cwd)
    const [commands, skills] = await Promise.all([api('command' + query), api('skill' + query)])
    return nativeCommands([...commands.data, { name: 'compact', description: '压缩当前会话上下文' },
      ...skills.data.map((skill: Payload) => ({ name: skill.id, description: skill.description }))])
  }
  const rpc = new Rpc(harness, cwd)
  const close = () => rpc.close()
  signal.addEventListener('abort', close, { once: true })
  try {
    await rpc.init()
    if (harness === 'codex') {
      const { data } = await rpc.call('skills/list', { cwds: [cwd] })
      return nativeCommands(data.flatMap((group: Payload) => group.skills), true)
    }
    // AGY advertises slash commands only after ACP session initialization.
    const ready = Promise.withResolvers<NativeCommand[]>()
    rpc.onEvent = (method, p) => {
      if (method === 'session/update' && p.update?.sessionUpdate === 'available_commands_update') {
        ready.resolve(nativeCommands(p.update.availableCommands))
      }
    }
    await rpc.call('session/new', { cwd, mcpServers: [] })
    const timeout = setTimeout(() => ready.reject(Error('命令列表超时')), 4000)
    try { return await ready.promise } finally { clearTimeout(timeout) }
  } finally {
    signal.removeEventListener('abort', close)
    close()
  }
}

export const aliases: Record<string, string> = {
  sessions: 'session', projects: 'project', models: 'model', agent: 'mode', agents: 'mode',
  variant: 'effort', keybinds: 'shortcuts', help: 'commands', rewind: 'undo',
  exit: 'quit', q: 'quit',
}

export function matchRank(name: string, query: string, description: string) {
  const key = name.toLowerCase()
  if (!query || key === query) return 0
  if (key.startsWith(query)) return 1
  if (key.includes(query)) return 2
  if (description.toLowerCase().includes(query)) return 3
  let i = 0
  for (const c of key) if (c === query[i]) i++
  return i === query.length ? 4 : Infinity
}
