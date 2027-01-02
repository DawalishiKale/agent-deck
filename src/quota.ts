import { createSignal, untrack } from 'solid-js'
import { Rpc, type Harness, type Payload } from './rpc'
import { locationQuery, openCodeAPI } from './opencode-api'

export type Limit = { group: string; window: string; remaining: number; reset?: number }
type Report = {
  limits: Limit[]; note?: string; updated?: number; loading?: boolean; error?: string
  buckets?: Record<string, Payload>
  plugin?: { scope?: string; server: string; revision: number; refreshing: boolean }
}
type Source = Harness | 'credits'
type Reason = 'open' | 'poll' | 'turn' | 'manual' | 'retry'
const percent = (value: number) => Math.max(0, Math.min(100, Math.round(value)))
const periods: Record<string, string> = { weekly: '7d', week: '7d', day: '1d', month: '30d' }

export function codexReport(data: Payload): Report {
  const limits: Limit[] = []
  const buckets: Record<string, Payload> = { ...data.rateLimitsByLimitId }
  if (!Object.keys(buckets).length && data.rateLimits) buckets[data.rateLimits.limitId || 'codex'] = data.rateLimits
  for (const [id, bucket] of Object.entries(buckets)) {
    const group = bucket.limitName || (id === 'codex' ? 'Codex' : id)
    for (const key of ['primary', 'secondary']) {
      const w = bucket[key]
      if (!Number.isFinite(w?.usedPercent)) continue
      const m = w.windowDurationMins
      const window = !m ? key : m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`
      limits.push({ group, window, remaining: percent(100 - w.usedPercent), reset: w.resetsAt ? w.resetsAt * 1000 : undefined })
    }
  }
  return { limits, buckets, note: data.ordinaryUsageAllowed === false ? '套餐用量暂不可用' : undefined }
}

// The app-server sends one sparse bucket. Null metadata/windows don't
// invalidate values already returned by account/rateLimits/read.
function mergeCodex(previous: Report, patch: Payload): Report {
  const id = patch.limitId || 'codex'
  const bucket = { ...previous.buckets?.[id] }
  if (patch.limitName) bucket.limitName = patch.limitName
  for (const key of ['primary', 'secondary']) {
    const w = patch[key]
    if (!Number.isFinite(w?.usedPercent)) continue
    bucket[key] = { usedPercent: w.usedPercent, windowDurationMins: w.windowDurationMins ?? bucket[key]?.windowDurationMins,
      resetsAt: w.resetsAt ?? bucket[key]?.resetsAt }
  }
  return { ...codexReport({ rateLimitsByLimitId: { ...previous.buckets, [id]: bucket } }), note: previous.note }
}

export function tokpulseReport(snapshot: Payload): Report {
  const limits: Limit[] = []
  let updated: number | undefined, loading = false, error: string | undefined
  for (const p of snapshot.providers ?? []) {
    if (p.loading) loading = true
    if (p.error) error = '部分额度刷新失败'
    for (const a of p.accounts ?? []) {
      if (a.panelOnly) continue
      if (a.error) error = '部分额度刷新失败'
      const checked = Number.isFinite(a.checkedAt) ? a.checkedAt : p.checkedAt
      const group = a.label && a.label !== p.label ? `${p.label} (${a.label})` : p.label
      for (const r of a.rows ?? []) {
        if (!Number.isFinite(r.percentRemaining)) continue
        if (Number.isFinite(checked)) updated = Math.min(updated ?? Infinity, checked)
        const key = typeof r.label === 'string' ? r.label.toLowerCase() : ''
        limits.push({
          group, window: periods[key] ?? r.label,
          remaining: percent(r.percentRemaining), reset: Number.isFinite(r.resetAt) ? r.resetAt : undefined,
        })
      }
    }
  }
  return { limits, updated, loading, error, plugin: {
    server: 'tokpulse-quota', revision: 0, refreshing: loading,
  } }
}

function pluginReport(snapshot: Payload): Report {
  const limits: Limit[] = []
  let updated: number | undefined, loading = false, error: string | undefined
  for (const p of snapshot.providers) {
    if (p.refreshing) loading = true
    if (p.error) error = '部分额度刷新失败'
    for (const r of p.rows) {
      if (!Number.isFinite(r.percentRemaining)) continue
      if (Number.isFinite(p.okAtMs)) updated = Math.min(updated ?? Infinity, p.okAtMs)
      limits.push({ group: p.label + (r.account ? ` (${r.account})` : ''),
        window: periods[r.window] ?? r.label, remaining: percent(r.percentRemaining), reset: Date.parse(r.resetsAt) || undefined })
    }
  }
  return { limits, updated, loading, error, plugin: {
    scope: snapshot.sourceScope, server: snapshot.serverId, revision: snapshot.revision, refreshing: loading,
  } }
}

export function agyReport(data: Payload): Report {
  const limits: Limit[] = []
  for (const group of data.groups ?? []) {
    for (const w of group.buckets ?? []) {
      if (!Number.isFinite(w.remaining_fraction)) continue
      limits.push({ group: group.name, window: periods[w.window] ?? w.window ?? w.name,
        remaining: percent(w.remaining_fraction * 100), reset: Date.parse(w.reset_time) || undefined })
    }
  }
  return { limits }
}

// Only fixed read-only commands: never forward an editor string to print mode.
export async function readQuota(source: Source, cwd: string, signal: AbortSignal, reason: Reason = 'open', sessionID?: string): Promise<Report> {
  if (source === 'codex') {
    const rpc = new Rpc('codex', cwd)
    const close = () => rpc.close()
    signal.addEventListener('abort', close, { once: true })
    try {
      await rpc.init()
      return codexReport(await rpc.call('account/rateLimits/read', {}))
    } finally { signal.removeEventListener('abort', close); close() }
  }
  if (source === 'opencode') {
    const api = await openCodeAPI(signal)
    const refresh = reason === 'turn' || reason === 'manual'
    try {
      const result = await api('rpc/tokpulse-quota/read' + locationQuery(cwd), { refresh })
      return tokpulseReport(result.output)
    } catch (e) {
      if (!(e instanceof Error && e.cause === 'rpc.unavailable')) throw e
    }
    const result = await api('rpc/slkiser.opencode-quota/' + (refresh ? 'refresh' : 'snapshot') + locationQuery(cwd),
      { sessionID: sessionID || undefined, reason: refresh ? reason : undefined })
    return pluginReport(result.output.snapshot)
  }
  const command = source === 'credits' ? 'credits' : 'usage'
  const args = source === 'credits' ? ['agy', '-p', '/credits', '--output-format', 'json'] : ['agy', 'usage', '--json']
  const timeout = AbortSignal.timeout(35000)
  const effective = AbortSignal.any([signal, timeout])
  const proc = Bun.spawn(args, {
    cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: effective,
  })
  // AGY emits the complete command result about a second before process exit.
  // Decode split UTF-8/JSON chunks and publish as soon as the result is valid.
  const decoder = new TextDecoder()
  let text = ''
  try {
    for await (const chunk of proc.stdout) {
      text += decoder.decode(chunk, { stream: true })
      if (!text.trimEnd().endsWith('}')) continue
      let result: Payload
      try { result = JSON.parse(text) } catch { continue }
      if (result.command?.name !== command || result.num_turns !== 0) throw Error('Unexpected AGY response')
      const data = result.command.data
      if (source === 'credits') return { limits: [], note: Number.isFinite(data.remaining_credits) ? `G1 剩余积分：${data.remaining_credits}` : undefined }
      return agyReport(data)
    }
    if (timeout.aborted) throw Object.assign(Error('AGY quota query timed out'), { name: 'TimeoutError' })
    const errText = (await new Response(proc.stderr).text()).trim().split('\n').at(-1)?.slice(0, 160)
    throw Error(errText || 'AGY query failed')
  } catch (e) {
    if (timeout.aborted && !signal.aborted) throw Object.assign(Error('AGY quota query timed out'), { name: 'TimeoutError' })
    throw e
  } finally {
    if (proc.exitCode === null) {
      try { proc.kill() } catch { /* Process already exited. */ }
    }
  }
}

export function localTime(ms: number) {
  const d = new Date(ms), two = (v: number) => String(v).padStart(2, '0')
  return `${two(d.getMonth()+1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

export type QuotaOptions = { timeoutMs?: number; retryDelays?: number[] }

// AGY/Codex share an account across tabs. OpenCode can select different
// provider credentials per session, so each tab binds its own source scope.
export class Quota {
  private state = createSignal<Report>({ limits: [] })
  readonly snapshot = this.state[0]
  private pending?: AbortController
  private reading?: Promise<void>
  private patches: Payload[] = []
  private checked = -Infinity
  private failedAt = -Infinity
  private deferred?: ReturnType<typeof setTimeout>
  private retryTimer?: ReturnType<typeof setTimeout>
  private retryCount = 0
  private queued?: { reason: 'manual' | 'turn'; sessionID?: string }
  private readingSnapshot = false
  private readonly timeoutMs: number
  private readonly retryDelays: number[]
  constructor(readonly source: Source, private read = readQuota, options: QuotaOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? (source === 'agy' || source === 'credits' ? 40000 : 15000)
    this.retryDelays = options.retryDelays ?? (source === 'opencode' ? [] : [10000, 30000])
  }

  rateLimits(patch: Payload) {
    if (!Number.isFinite(patch?.primary?.usedPercent) && !Number.isFinite(patch?.secondary?.usedPercent)) return
    if (this.pending) this.patches.push(patch)
    clearTimeout(this.deferred); clearTimeout(this.retryTimer); this.retryCount = 0
    this.checked = Date.now()
    this.state[1](old => ({ ...mergeCodex(old, patch), updated: this.checked, error: undefined }))
  }

  changed(snapshot: Payload) {
    const plugin = untrack(this.snapshot).plugin
    if (!plugin || !Array.isArray(snapshot?.providers) || plugin.scope !== snapshot.sourceScope ||
      plugin.server !== snapshot.serverId || snapshot.revision <= plugin.revision) return
    this.state[1](pluginReport(snapshot))
  }

  refresh(cwd: string, reason: Reason = 'open', sessionID?: string): Promise<void> {
    if (this.source === 'opencode') return this.refreshOnce(cwd, reason, sessionID)
    // Concurrent service clients await the actual provider read. Once the
    // report is published a manual request may immediately start a new one.
    if (this.pending && this.reading) return this.reading
    this.reading = this.refreshOnce(cwd, reason, sessionID)
    return this.reading
  }
  private async refreshOnce(cwd: string, reason: Reason, sessionID?: string) {
    const now = Date.now()
    const wait = this.checked + 30000 - now
    const failWait = this.failedAt + 5000 - now
    const snapshot = this.source === 'opencode' && (reason === 'open' || reason === 'poll')
    if (!snapshot && reason !== 'manual' && reason !== 'retry') {
      if (wait > 0) {
        // Coalesce bursts, but don't lose the last step of a short/background turn.
        if (reason === 'turn') {
          clearTimeout(this.deferred)
          this.deferred = setTimeout(() => void this.refresh(cwd, reason, sessionID), wait)
        }
        return
      }
      if (failWait > 0) return
    }
    if (this.pending) {
      // Reading the plugin cache cannot satisfy a simultaneous provider refresh.
      if (this.readingSnapshot && (reason === 'manual' || reason === 'turn') && this.queued?.reason !== 'manual') {
        this.queued = { reason, sessionID }
      }
      return
    }
    if (reason === 'manual') this.retryCount = 0
    if (!snapshot) { clearTimeout(this.deferred); clearTimeout(this.retryTimer) }
    this.readingSnapshot = snapshot
    const controller = this.pending = new AbortController()
    const set = this.state[1]
    if (!snapshot || !untrack(this.snapshot).plugin) set(old => ({ ...old, loading: true, error: undefined }))
    const timeout = AbortSignal.timeout(this.timeoutMs)
    try {
      const signal = AbortSignal.any([controller.signal, timeout])
      let report = await this.read(this.source, cwd, signal, reason, sessionID)
      signal.throwIfAborted()
      if (!snapshot) {
        if (report.error) this.failedAt = Date.now()
        else { this.checked = Date.now(); this.failedAt = -Infinity; this.retryCount = 0 }
      }
      const previous = untrack(this.snapshot)
      if (report.plugin && previous.plugin?.server === report.plugin.server && previous.plugin.revision > report.plugin.revision) {
        set({ ...previous, loading: previous.plugin.refreshing })
        return
      }
      for (const patch of this.patches) report = mergeCodex(report, patch)
      if (!report.plugin) report.updated = this.patches.length ? previous.updated : report.updated ?? Date.now()
      set({ ...report, note: report.note || (!report.limits.length && !report.loading ? '后端未提供额度' : undefined) })
      if (report.plugin?.server === 'tokpulse-quota' && report.loading) {
        if (this.retryCount < 8) {
          this.retryCount++
          clearTimeout(this.retryTimer)
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined
            void this.refresh(cwd, 'poll', sessionID)
          }, 1500)
          this.retryTimer.unref?.()
        }
      } else if (report.plugin?.server === 'tokpulse-quota') {
        this.retryCount = 0
      }
    } catch (e) {
      if (!controller.signal.aborted && !this.patches.length) {
        if (!snapshot) this.failedAt = Date.now()
        const unavailable = this.source === 'opencode' && e instanceof Error && e.cause === 'rpc.unavailable'
        const timedOut = timeout.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timed? ?out|超时/i.test(e.message)))
        const nextDelay = this.retryDelays[this.retryCount]
        const errorText = unavailable ? '额度插件未加载'
          : timedOut ? (untrack(this.snapshot).updated ? '刷新超时 · 点此重试' : '额度查询超时 · 点此重试')
            : (untrack(this.snapshot).updated ? '刷新失败 · 点此重试' : '额度暂不可用 · 点此重试')
        set(old => ({ ...old, loading: false, error: errorText }))
        if (nextDelay != null) {
          this.retryCount++
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined
            void this.refresh(cwd, 'retry', sessionID)
          }, nextDelay)
          this.retryTimer.unref?.()
        }
      }
    } finally {
      this.pending = undefined
      this.patches = []
      const next = this.queued
      this.queued = undefined
      if (next && !controller.signal.aborted) await this.refreshOnce(cwd, next.reason, next.sessionID)
    }
  }
  close() { clearTimeout(this.deferred); clearTimeout(this.retryTimer); this.pending?.abort() }
}
