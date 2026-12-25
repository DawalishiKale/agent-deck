import { createEffect, createMemo, onCleanup, type Accessor } from 'solid-js'
import { watchQuotaEvents } from './opencode-api'
import { Quota, readQuota } from './quota'
import type { DeckClient } from './service-client'
import type { Session } from './session'

export function monitorQuotas(tabs: Accessor<Session[]>, current: Accessor<Session>, visible: Accessor<boolean>, service?: DeckClient) {
  const read: typeof readQuota = service ? (source, cwd, _signal, reason, id) =>
    service.call('quota', { source, cwd, reason, id }) : readQuota
  const clientOpts = (s: 'codex' | 'agy' | 'credits') => service
    ? { timeoutMs: s === 'codex' ? 20000 : 45000, retryDelays: [12000, 35000] }
    : undefined
  const accounts = {
    codex: new Quota('codex', read, clientOpts('codex')),
    agy: new Quota('agy', read, clientOpts('agy')),
    credits: new Quota('credits', read, clientOpts('credits')),
  }
  const plugins = new Map<Session, Quota>()
  function source(tab: Session) {
    if (tab.harness !== 'opencode') return accounts[tab.harness]
    let quota = plugins.get(tab)
    if (!quota) plugins.set(tab, quota = new Quota('opencode'))
    return quota
  }

  // Observe the lifetime of each turn, independently of focus and sidebar mounts.
  createEffect(() => {
    const open = tabs()
    for (const [tab, quota] of plugins) {
      if (!open.includes(tab)) { quota.close(); plugins.delete(tab) }
    }
    for (const tab of open) {
      const quota = source(tab)
      const step = () => void quota.refresh(tab.cwd, 'turn', tab.state.id)
      tab.onQuotaStep = step
      if (tab.codex) tab.onRateLimits = limits => quota.rateLimits(limits)
      let generating = false
      createEffect(() => {
        const active = tab.state.phase === '生成中'
        if (generating && !active) step()
        generating = active
      })
      onCleanup(() => { tab.onQuotaStep = tab.onRateLimits = undefined })
    }
  })

  const shown = createMemo(() => visible() ? current() : undefined)
  createEffect(() => {
    const tab = shown()
    if (!tab) return
    const quota = source(tab)
    const id = tab.harness === 'opencode' ? tab.state.id : undefined
    // On a cold service the plugin or event stream may not yet be ready. Catch
    // the first result without making users wait for the next minute poll.
    let retry: ReturnType<typeof setTimeout> | undefined
    let disposed = false
    const first = setTimeout(async () => {
      await quota.refresh(tab.cwd, 'open', id)
      if (disposed || tab.harness !== 'opencode') return
      const report = quota.snapshot()
      if (report.loading || !report.plugin) {
        retry = setTimeout(() => {
          if (quota.snapshot() === report) void quota.refresh(tab.cwd, 'poll', id)
        }, 3000)
      }
    }, 100)
    // Plugin snapshots are local; the plugin applies its own provider polling floor.
    const periodic = setInterval(() => void quota.refresh(tab.cwd, 'poll', id), tab.harness === 'opencode' ? 60000 : 300000)
    onCleanup(() => { disposed = true; clearTimeout(first); clearTimeout(retry); clearInterval(periodic) })
  })

  const hasOpenCode = createMemo(() => tabs().some(t => t.harness === 'opencode'))
  createEffect(() => {
    if (!hasOpenCode()) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function listen() {
      try {
        await watchQuotaEvents(controller.signal, event => {
          for (const [tab, quota] of plugins) {
            if (event.location?.directory !== tab.cwd) continue
            if (event.type === 'rpc.slkiser.opencode-quota.changed') quota.changed(event.data.snapshot)
            if (event.type === 'session.step.ended' && tab.state.id && event.data.sessionID === tab.state.id) tab.onQuotaStep?.()
          }
        })
      } catch { /* Snapshot polling covers gaps while the service reconnects. */ }
      if (!controller.signal.aborted) timer = setTimeout(listen, 5000)
    }
    timer = setTimeout(listen, 50)
    onCleanup(() => { clearTimeout(timer); controller.abort() })
  })
  onCleanup(() => {
    for (const quota of [...Object.values(accounts), ...plugins.values()]) quota.close()
  })
  return { source, credits: accounts.credits }
}
