import type { Payload } from './rpc'
import type { Message } from './session'

export const locationQuery = (cwd: string) => '?location%5Bdirectory%5D=' + encodeURIComponent(cwd)

// The service broadcasts all projects on one stream. Route only the two
// events the quota monitor needs; reconnect against the current endpoint.
export async function watchQuotaEvents(signal: AbortSignal, receive: (event: Payload) => void) {
  const [{ OpenCode }, { Service }] = await Promise.all([import('@opencode/client'), import('@opencode/client/service')])
  const endpoint = await Service.ensure()
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const types = ['rpc.slkiser.opencode-quota.changed', 'session.step.ended'] as const
  for await (const event of client.event.subscribe({ signal, types })) {
    if (event.type !== 'server.connected') receive(event)
  }
}

export async function revertBoundary(id: string, signal: AbortSignal) {
  const api = await openCodeAPI(signal)
  return (await api(`session/${encodeURIComponent(id)}`)).data.revert as
    { messageID: string; snapshot?: string; files?: unknown[] } | undefined
}

// A small, read-only first screen while ACP restores the authoritative history.
export async function recentMessages(id: string, signal: AbortSignal): Promise<Message[]> {
  const api = await openCodeAPI(signal)
  const path = `session/${encodeURIComponent(id)}`
  const [page, session] = await Promise.all([api(`${path}/message?order=desc&limit=8`), api(path)])
  if (session.data.revert) return []
  const rows: Message[] = []
  for (const msg of page.data.reverse()) {
    if (msg.type === 'user' && msg.text) rows.push({ kind: 'user', text: msg.text })
    if (msg.type !== 'assistant') continue
    for (const part of msg.content ?? []) {
      if (part.type === 'text' && part.text) rows.push({ kind: 'assistant', text: part.text })
      if (part.type === 'tool' && part.name) rows.push({ kind: 'tool', text: part.name, status: part.state?.status })
    }
  }
  return rows.slice(-16)
}

export async function openCodeAPI(signal: AbortSignal) {
  const { Service } = await import('@opencode/client/service')
  const endpoint = await Service.ensure()
  return async (path: string, input?: Payload, method = input ? 'POST' : 'GET') => {
    const generation = path.endsWith('/generate') || path === 'experimental/generate/text'
    const response = await fetch(new URL('/api/' + path, endpoint.url), {
      headers: { ...Service.headers(endpoint), 'Content-Type': 'application/json' },
      signal: generation ? signal : AbortSignal.any([signal, AbortSignal.timeout(method === 'GET' ? 3500 : 30000)]), redirect: 'error',
      method, body: input && JSON.stringify(path.startsWith('rpc/') ? { input } : input),
    })
    if (!response.ok) {
      const failure = path.startsWith('rpc/') ? await response.json().catch(() => null) as Payload | null : null
      throw Error(`OpenCode: ${response.status}`, { cause: failure?.type })
    }
    return response.status === 204 ? {} : await response.json() as Payload
  }
}
