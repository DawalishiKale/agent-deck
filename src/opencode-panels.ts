import { createHash } from 'node:crypto'
import { readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Payload } from './rpc'
import type { Quota } from './quota'
import { locationQuery, openCodeAPI } from './opencode-api'

export type Line = { label: string; value?: string; status?: string; heading?: boolean }
export type Panel = { version?: string; lines: Line[] }
export type Panels = Partial<Record<'Context' | 'MCP' | 'Modified Files' | 'OMO-Slim' | 'Magic Context' | 'AFT', Panel>>

function duration(ms: number) {
  if (ms >= 86400000) return `${(ms / 86400000).toFixed(1)}d`
  if (ms >= 3600000) return `${Math.floor(ms / 3600000)}h`
  return `${Math.max(0, Math.floor(ms / 60000))}m`
}

// Magic Context runs a separate, project-scoped local RPC server. Match the
// discovery record against the live instance before sending its bearer token.
async function magic(directory: string, sessionId: string, signal: AbortSignal): Promise<Line[]> {
  const root = process.env.MAGIC_CONTEXT_STORAGE_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'cortexkit/magic-context')
  const hash = createHash('sha256').update(await realpath(directory)).digest('hex').slice(0, 16)
  const dir = join(root, 'rpc', hash)
  const files = (await readdir(dir)).filter(f => /^port-.*\.json$/.test(f))
  const snapshots = files.map(async file => {
    const record = await Bun.file(join(dir, file)).json()
    if (!Number.isInteger(record.port) || !record.instance_id) throw Error('Invalid discovery record')
    const base = `http://127.0.0.1:${record.port}`
    const health = await fetch(base + '/health', { signal, redirect: 'error' })
    const info = await health.json() as Payload
    if (!health.ok || info.pid !== record.pid || info.instance_id !== record.instance_id) throw Error('Stale instance')
    const res = await fetch(base + '/rpc/sidebar-snapshot', {
      method: 'POST', signal, redirect: 'error', body: JSON.stringify({ directory, sessionId }),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${record.token}` },
    })
    const data = await res.json() as Payload
    if (!res.ok || data.error || data.sessionId !== sessionId) throw Error('No snapshot')
    return data
  })
  const s = await Promise.any(snapshots)
  const lines: Line[] = [
    { label: 'Historian', value: s.historianRunning ? 'running' : 'idle' },
    { label: 'Compartments', value: String(s.compartmentCount) },
    { label: 'Memory', heading: true }, { label: 'Memories', value: String(s.memoryCount) },
  ]
  if (s.sessionNoteCount) lines.push({ label: 'Notes', value: String(s.sessionNoteCount) })
  if (s.lastDreamerRunAt || s.dreamerBacklog) {
    lines.push({ label: 'Dreamer', heading: true })
    if (s.lastDreamerRunAt) lines.push({ label: 'Last run', value: duration(Date.now() - s.lastDreamerRunAt) + ' ago' })
    for (const [label, count] of Object.entries<Payload>(s.dreamerBacklog ?? {})) {
      lines.push({ label, value: `${count.pending}/${count.total}` })
    }
  }
  if (s.newWorkTokens) lines.push({ label: 'Stats', heading: true }, { label: 'Total tokens', value: new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 0 }).format(s.newWorkTokens) })
  return lines
}

async function defaultPreset(cwd: string) {
  const global = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode')
  for (const dir of [join(cwd, '.opencode'), global]) {
    for (const ext of ['jsonc', 'json']) {
      const file = Bun.file(join(dir, `oh-my-opencode-slim.${ext}`))
      if (!await file.exists()) continue
      const config = Bun.JSONC.parse(await file.text()) as Payload
      if (config.preset) return { name: config.preset, agents: config.presets?.[config.preset] }
    }
  }
}

export function quotaPanel(quota: Quota): Panel | undefined {
  const report = quota.snapshot()
  if (!report.plugin && !report.error) return
  const lines: Line[] = []
  let last = ''
  for (const r of report.limits) {
    if (last !== r.group) lines.push({ label: r.group })
    last = r.group
    const filled = Math.round(r.remaining / 5)
    const reset = (r.reset ?? 0) - Date.now()
    lines.push({ label: `${r.window} ${'█'.repeat(filled)}${'░'.repeat(20 - filled)}`,
      value: `${r.remaining}%` + (reset > 0 ? ` ${duration(reset)}` : '') })
  }
  if (report.error) lines.push({ label: report.error })
  return lines.length || report.loading ? { lines } : undefined
}

export class OpenCodePanels {
  private models = new Map<string, string>()
  constructor(private cwd: string) {}

  async load(id: string, signal: AbortSignal): Promise<Panels> {
    const api = await openCodeAPI(signal), query = locationQuery(this.cwd)
    const request = async (path: string, input?: Payload) => (await api(path, input))[input ? 'output' : 'data']
    const rpc = (method: string) => request('rpc/' + method + query, id ? { sessionID: id } : {})
    const list = (path: string): Promise<Payload[]> => request(path + query)
    const result: Panels = {}
    const jobs: Promise<void>[] = []
    function section(name: keyof Panels, load: () => Promise<Line[]>, version?: string) {
      jobs.push(load().then(lines => { if (lines.length) result[name] = { lines, version } })
        .catch(() => { result[name] = { version, lines: [{ label: 'Unavailable' }] } }))
    }
    section('MCP', async () => (await list('mcp')).map(m => {
      const status = m.status.status as string
      return { label: m.name, status, value: status[0].toUpperCase() + status.slice(1) }
    }))
    if (id) {
      const path = 'session/' + encodeURIComponent(id)
      section('Context', async () => {
        const { window: w } = await request('experimental/' + path + '/context/usage')
        const tokens = w.measured + (w.lastOutput ?? 0)
        if (!tokens) return []
        const lines = [{ label: `${tokens.toLocaleString('en-US')} tokens` }]
        if (w.limit) lines.push({ label: `${Math.round(tokens / w.limit * 100)}% used` })
        return lines
      })
      section('Modified Files', async () => (await request(path + '/diff')).map((f: Payload) => ({
        label: f.file, value: `+${f.additions} -${f.deletions}`,
      })))
    }
    const plugins = await list('plugin').catch(() => [])
    for (const p of plugins) {
      if (p.state.status !== 'active') continue
      const version = p.source.version
      switch (p.id) {
        case 'oh-my-opencode-slim': section('OMO-Slim', async () => {
          const [agents, bound, defaults, models] = await Promise.all([
            list('agent'), id ? rpc('oh-my-opencode-slim.session-preset.v1/read').catch(() => null) : null,
            defaultPreset(this.cwd).catch(() => null), this.models.size ? [] : list('model').catch(() => []),
          ])
          for (const m of models) this.models.set(`${m.providerID}/${m.id}`, m.name)
          const team = bound?.team?.agentModels ?? defaults?.agents
          const name = bound?.presetName ?? defaults?.name
          const lines: Line[] = name ? [{ label: `Preset ${name}` }] : []
          for (const a of agents) {
            if (team ? !Object.hasOwn(team, a.id) : !a.model || a.hidden) continue
            const model = bound?.team?.agentModels?.[a.id] ?? (a.model && `${a.model.providerID}/${a.model.id}`)
            if (model) lines.push({ label: a.name, value: this.models.get(model) ?? model.split('/').at(-1), status: 'agent' })
          }
          return lines
        }, version); break
        case 'opencode-magic-context':
          if (id) section('Magic Context', () => magic(this.cwd, id, AbortSignal.any([signal, AbortSignal.timeout(2000)])), version)
          else result['Magic Context'] = { version, lines: [{ label: '会话建立后显示记忆与上下文' }] }
          break
        case 'aft-opencode':
          section('AFT', async () => {
            const aft = await rpc('aft/getStatus')
            if (!aft.search_index) return [{ label: 'Starts on the first tool call.' }]
            const lines: Line[] = [{ label: 'Search Index', value: aft.search_index.status }, { label: 'Semantic Index', value: aft.semantic_index?.status }]
            const counts = aft.status_bar_values
            if (counts) lines.push({ label: 'Diagnostics', value: `E${counts.errors ?? '?'} W${counts.warnings ?? '?'} · T${counts.todos ?? '?'}` })
            return lines
          }, version)
          break
      }
    }
    await Promise.all(jobs)
    return result
  }
}
