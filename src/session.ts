import { watch, statSync, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'
import { createMutable } from 'solid-js/store'
import { batch } from 'solid-js'
import { labels, Rpc, type Harness, type Payload } from './rpc'
import { oneLine, type Entry } from './history'
import { discoverCommands, type NativeCommand } from './commands'
import { deferredPhoto, type Photo } from './images'
import { createAdapter, type AdapterEvent, type HarnessAdapter, type Input, type ReloadAfterCommit } from './adapters'

export { deferredPhoto }
export { agyTranscriptPath, agyTranscriptTailState, agyTrailingError, deferredPhotoFile, hydrateAgyImages, hydrateAgyImagesAsync, readTranscriptTailLines } from './adapters/agy'
export { codexAccess } from './adapters/codex'
export type ToolDisplay = 'compact' | 'full' | 'hide'
export type ThinkingDisplay = 'summary' | 'full' | 'off'
export type QueuedItem = { id: string; text: string; imageCount: number }
export type ThoughtPart = { id?: string; text: string; durationMs?: number }
export type Message = {
  kind: 'user' | 'assistant' | 'tool' | 'error' | 'info'
  text: string
  id?: string
  previousTurn?: string
  turnID?: string
  status?: string
  detail?: string
  images?: Photo[]
  historyImages?: ReturnType<typeof deferredPhoto>[]
  thoughts?: ThoughtPart[]
}
const CANCELLED_TOOL_STATUSES = new Set(['cancelled', 'canceled', 'aborted', 'declined'])

export function isCancelledToolStatus(status?: string): boolean {
  return !!status && CANCELLED_TOOL_STATUSES.has(status.toLowerCase())
}

export function isTerminalToolStatus(status?: string): boolean {
  if (!status) return false
  const s = status.toLowerCase()
  return s === 'completed' || s === 'failed' || CANCELLED_TOOL_STATUSES.has(s)
}

export function activeTurnTools(messages: Message[]): Message[] {
  let start = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind === 'user') { start = i + 1; break }
  }
  const active: Message[] = []
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]
    if (m.kind === 'tool' && !isTerminalToolStatus(m.status)) active.push(m)
  }
  return active
}

export function messagePhotos(m: Message) {
  return m.historyImages?.map(load => load()).filter((p): p is Photo => !!p) ?? m.images
}
export type Choice = { id: string; name: string }
export type Setting = 'model' | 'mode' | 'effort'

// Never persist approvals into another client or silently answer a question as a permission.
export function permission(method: string, p: Payload) {
  if (method === 'session/request_permission') {
    const option = p.options?.find((o: Payload) => o.kind === 'allow_once')
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
  }
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    return { decision: !p.availableDecisions || p.availableDecisions.includes('accept') ? 'accept' : 'decline' }
  }
}

function fileSig(path: string) {
  try {
    const st = statSync(path)
    return `${st.size}:${Math.trunc(st.mtimeMs)}`
  } catch { return '' }
}

export class Session {
  readonly state = createMutable({
    id: '', title: '新会话', draft: '', phase: '', phaseHint: '', generationStartedAt: 0, backgroundTasks: 0, unread: false, model: '', mode: '', usage: '',
    messages: [] as Message[], recent: [] as Message[], models: [] as Choice[], modes: [] as Choice[],
    effort: '', efforts: [] as Choice[], commands: [] as NativeCommand[], commandStatus: '',
    panels: {} as Record<string, string[]>, todos: [] as string[],
    images: [] as Photo[], attaching: false, revertID: '',
    rewindStage: '' as '' | 'pending' | 'committed',
    showThinking: undefined as boolean | undefined,
    thinkingDisplay: 'summary' as ThinkingDisplay,
    toolDisplay: 'compact' as ToolDisplay,
    queued: [] as QueuedItem[],
    expanded: {} as Record<string, boolean>,
  })
  private readonly adapter: HarnessAdapter
  // Local to this viewer, including when the main conversation is hosted.
  readonly btw = createMutable({ question: '', answer: '', error: '', pending: false })
  private sideRequest?: AbortController
  readonly capabilities
  private rpc?: Rpc
  private discovery?: AbortController
  private preview?: AbortController
  private rewindController?: AbortController
  private commandsLoaded = false
  private connected = false
  private turn = ''
  private lastTurn?: string
  private cancelRequested = false
  private pendingDrain = false
  private pendingForceSend = false
  private lastActivityAt = 0
  private activityTimer?: ReturnType<typeof setInterval>
  private transcriptWatcher?: FSWatcher
  private transcriptTimer?: ReturnType<typeof setTimeout>
  private deferredSync?: ReturnType<typeof setTimeout>
  private lastTranscriptSyncAt = 0
  private turnBaseStep = -1
  private turnHadAssistantOutput = false
  private transcriptSig = ''
  private transcriptQuietUntil = 0
  private tools = new Map<string, number>()
  private thoughtStarts = new WeakMap<ThoughtPart, number>()
  private queuedPayloads = new Map<string, Input>()
  private replay?: Message[]
  private pendingText?: { id?: string; text: string; thought: boolean }
  private frame?: ReturnType<typeof setTimeout>
  private generation = 0
  scrollTop?: number
  window = { count: 36, end: 0 }
  jumps: { count: number; end: number; top: number }[] = []
  acquire?: () => Rpc | undefined
  onQuotaStep?: () => void
  onRateLimits?: (limits: Payload) => void
  onMessageChange?: (index: number) => void
  serviceKey?: string
  staleThresholdMs = 60_000
  staleCheckIntervalMs = 15_000
  transcriptDebounceMs = 400
  transcriptGraceMs = 1500
  transcriptSyncCooldownMs = 2000
  constructor(readonly harness: Harness, readonly cwd: string, entry?: Entry) {
    if (entry) { this.state.id = entry.id; this.state.title = entry.title }
    this.adapter = createAdapter(harness, {
      cwd, state: this.state, active: rpc => this.rpc === rpc, emit: event => this.receive(event),
    })
    this.capabilities = { ...this.adapter.capabilities, redo: !!this.adapter.redo, compact: !!this.adapter.compact }
  }
  get codex() { return this.harness === 'codex' }
  get ready() { return this.connected }
  get hasBackgroundTasks() {
    return this.state.backgroundTasks > 0 || (this.harness === 'agy' && activeTurnTools(this.state.messages).length > 0)
  }
  async askSide(question: string) {
    if (!question.trim() || this.sideRequest) return
    const request = this.sideRequest = new AbortController()
    Object.assign(this.btw, { question, answer: '', error: '', pending: true })
    const timeout = setTimeout(() => request.abort(), 120000)
    try {
      const text = (await this.adapter.askSide(question, request.signal))?.trim()
      if (!text) throw Error('后端未返回回答')
      if (this.sideRequest === request) this.btw.answer = text
    } catch (error) {
      if (this.sideRequest === request) this.btw.error = request.signal.aborted ? '临时提问超时' : String(error)
    } finally {
      clearTimeout(timeout)
      if (this.sideRequest === request) {
        this.sideRequest = undefined
        this.btw.pending = false
      }
    }
  }
  dismissSide() {
    this.sideRequest?.abort()
    this.sideRequest = undefined
    Object.assign(this.btw, { question: '', answer: '', error: '', pending: false })
  }
  async loadCommands() {
    if (this.commandsLoaded || this.discovery || (this.rpc && this.capabilities.commandPrefix === '/')) return
    const controller = this.discovery = new AbortController()
    this.state.commandStatus = '正在加载后端命令…'
    try {
      const items = await discoverCommands(this.harness, this.cwd, controller.signal)
      if (!controller.signal.aborted) this.setCommands(items)
    } catch {
      if (!controller.signal.aborted) this.state.commandStatus = '后端命令暂不可用'
    } finally {
      if (this.discovery === controller) this.discovery = undefined
    }
  }
  private setCommands(items: NativeCommand[]) {
    this.commandsLoaded = true
    this.discovery?.abort()
    this.state.commandStatus = ''
    this.state.commands = items
    if (this.capabilities.commandPrefix === '/') this.state.panels.Commands = items.map(c => '/' + c.name)
  }
  private get log() { return this.replay ?? this.state.messages }
  private note(text: string, kind: Message['kind'] = 'info') { this.log.push({ kind, text }) }
  private touchActivity() {
    this.lastActivityAt = Date.now()
    if (!this.cancelRequested && this.state.phaseHint) this.state.phaseHint = ''
  }
  private startActivityMonitor(forceReset = false) {
    this.lastActivityAt = Date.now()
    // Reset timer on handoff turns, while keeping the initial start when a native
    // started event follows the same local submit.
    if (forceReset || !this.activityTimer) this.state.generationStartedAt = this.lastActivityAt
    if (this.activityTimer) return
    this.activityTimer = setInterval(() => this.checkStale(), this.staleCheckIntervalMs)
    this.activityTimer.unref?.()
  }
  private stopActivityMonitor() {
    if (this.activityTimer) { clearInterval(this.activityTimer); this.activityTimer = undefined }
    this.state.generationStartedAt = 0
  }
  private checkBackgroundIdle() {
    const s = this.state
    if (s.phase !== '生成中' || this.cancelRequested || !s.id) return false
    const inspected = this.adapter.inspectActiveTranscript?.(s.id)
    if (!inspected) return false
    if (inspected.hint) { s.phaseHint = inspected.hint; return false }
    const stepAdvanced = inspected.lastStepIndex != null && inspected.lastStepIndex >= 0
      ? inspected.lastStepIndex > this.turnBaseStep
      : this.turnHadAssistantOutput
    const count = Math.max(inspected.runningBackgroundCount ?? 0, activeTurnTools(s.messages).length)
    if (inspected.replyDoneWithBackground && stepAdvanced && count > 0) {
      this.flushText()
      this.stopActivityMonitor()
      this.cancelRequested = false
      s.backgroundTasks = count
      s.phase = ''
      s.phaseHint = ''
      s.unread = true
      this.onQuotaStep?.()
      return true
    }
    return false
  }
  checkStale(now = Date.now()) {
    const s = this.state
    if (s.phase !== '生成中' || this.cancelRequested || !this.lastActivityAt) return
    if (this.checkBackgroundIdle()) return
    const elapsed = now - this.lastActivityAt
    if (elapsed < this.staleThresholdMs) return
    const mins = Math.max(1, Math.floor(elapsed / 60_000))
    const pendingTool = activeTurnTools(s.messages).length > 0
    s.phaseHint = pendingTool ? `等待工具中 (${mins}m)` : `静默等待中 (${mins}m)`
  }
  private stopTranscriptWatch() {
    if (this.transcriptTimer) { clearTimeout(this.transcriptTimer); this.transcriptTimer = undefined }
    if (this.deferredSync) { clearTimeout(this.deferredSync); this.deferredSync = undefined }
    if (this.transcriptWatcher) { try { this.transcriptWatcher.close() } catch {} this.transcriptWatcher = undefined }
  }
  private watchTranscript() {
    this.stopTranscriptWatch()
    const file = this.state.id && this.adapter.transcriptPath?.(this.state.id)
    if (!file) return
    this.transcriptSig = fileSig(file)
    try {
      const watcher = watch(dirname(file), (_event, name) => {
        if (name && String(name) !== basename(file)) return
        if (this.transcriptTimer) clearTimeout(this.transcriptTimer)
        this.transcriptTimer = setTimeout(() => {
          this.transcriptTimer = undefined
          this.handleTranscriptChange()
        }, this.transcriptDebounceMs)
        this.transcriptTimer.unref?.()
      })
      watcher.on('error', () => this.stopTranscriptWatch())
      watcher.unref?.()
      this.transcriptWatcher = watcher
    } catch { /* Transcript directory may not exist yet for brand-new sessions. */ }
  }
  handleTranscriptChange() {
    const file = this.state.id && this.adapter.transcriptPath?.(this.state.id)
    if (!file || !this.connected) return
    const sig = fileSig(file)
    if (!sig || sig === this.transcriptSig) return
    this.transcriptSig = sig
    if (Date.now() < this.transcriptQuietUntil) return
    const s = this.state
    if (!s.phase) {
      if (s.backgroundTasks > 0) {
        const inspected = this.adapter.inspectActiveTranscript?.(s.id)
        if (inspected && (inspected.runningBackgroundCount ?? 0) === 0 && activeTurnTools(s.messages).length === 0) {
          s.backgroundTasks = 0
        }
        return
      }
      void this.sync()
    } else if (s.phase === '生成中' && !this.cancelRequested) {
      if (!this.checkBackgroundIdle()) {
        const hint = this.adapter.activeTranscriptHint?.(this.state.id)
        if (hint) s.phaseHint = hint
      }
    }
  }
  async sync() {
    const s = this.state
    if (!this.connected || !this.rpc || !s.id || s.phase || s.backgroundTasks > 0) return
    const now = Date.now()
    const wait = this.lastTranscriptSyncAt + this.transcriptSyncCooldownMs - now
    if (wait > 0) {
      if (!this.deferredSync) {
        this.deferredSync = setTimeout(() => {
          this.deferredSync = undefined
          void this.sync()
        }, wait)
        this.deferredSync.unref?.()
      }
      return
    }
    this.lastTranscriptSyncAt = now
    await this.run(async (rpc, generation) => {
      this.tools.clear()
      this.replay = []
      const lastTurn = await this.adapter.connect(rpc, this.replay)
      if (generation !== this.generation || this.rpc !== rpc) return
      this.lastTurn = lastTurn
      if (this.replay) { s.messages = this.replay; this.replay = undefined }
      const file = s.id && this.adapter.transcriptPath?.(s.id)
      if (file) {
        this.transcriptSig = fileSig(file)
        this.transcriptQuietUntil = Date.now() + this.transcriptGraceMs
      }
    })
  }
  private flushText() {
    const chunk = this.pendingText
    if (!chunk) return
    clearTimeout(this.frame); this.pendingText = undefined
    if (chunk.thought) this.thought(chunk.text, chunk.id)
    else { this.finishThoughtTiming(); this.delta('assistant', chunk.text, chunk.id) }
  }
  // Keep display-only events out of the transcript indices, search and copied replies.
  private thought(text: string, id?: string, replace = false) {
    const owner = this.log.at(-1)
    if (!owner || !text) return
    const now = this.replay ? undefined : Date.now()
    if (!owner.thoughts) {
      const part: ThoughtPart = { id, text }
      owner.thoughts = [part]
      if (now) this.thoughtStarts.set(owner.thoughts[0], now)
      return
    }
    const parts = owner.thoughts
    const last = parts.at(-1)
    if (last && last.id === id) {
      last.text = replace ? text : last.text + text
      const started = now ? this.thoughtStarts.get(last) : undefined
      if (now && started && now - started >= 100) last.durationMs = now - started
    } else {
      parts.push({ id, text })
      if (now) this.thoughtStarts.set(parts.at(-1)!, now)
    }
  }
  private finishThoughtTiming() {
    if (this.replay) return
    const last = this.log.at(-1)?.thoughts?.at(-1)
    const started = last ? this.thoughtStarts.get(last) : undefined
    if (last && started) {
      const elapsed = Date.now() - started
      if (elapsed >= 100) last.durationMs = Math.max(last.durationMs ?? 0, elapsed)
      this.thoughtStarts.delete(last)
    }
  }
  private stream(text: string, id?: string, thought = false) {
    if (!text) return
    if (this.replay) return thought ? this.thought(text, id) : this.delta('assistant', text, id)
    if (this.pendingText && this.pendingText.id === id && this.pendingText.thought === thought) { this.pendingText.text += text; return }
    this.flushText()
    const last = this.log.at(-1)
    if (!thought && (last?.kind !== 'assistant' || last.id !== id)) return this.delta('assistant', text, id)
    this.pendingText = { text, id, thought }
    this.frame = setTimeout(() => this.flushText(), 16)
  }
  private delta(kind: 'user' | 'assistant', text: string, id?: string, replace = false) {
    if (!text) return
    const last = this.log.at(-1)
    if (last?.kind === kind && last.id === id) last.text = replace ? text : last.text + text
    else this.log.push({ kind, text, id })
  }
  private tool(id: string, title?: string, status?: string, detail?: string) {
    this.finishThoughtTiming()
    const log = this.log
    if (!this.tools.has(id)) {
      this.tools.set(id, log.length)
      log.push({ kind: 'tool', id, text: title || '工具' })
    }
    const item = log[this.tools.get(id)!]
    if (title) item.text = oneLine(title)
    if (status && status !== item.status) {
      item.status = status
      if (!this.replay && this.state.phase === '生成中' && (status === 'completed' || status === 'failed')) this.onQuotaStep?.()
    }
    if (detail) item.detail = detail.slice(0, 24000)
    if (!this.replay) this.onMessageChange?.(this.tools.get(id)!)
  }

  event(method: string, p: Payload) {
    const owner = p.sessionId ?? p.threadId
    if (this.state.id && owner && owner !== this.state.id) return
    if (!this.replay && !this.state.phase && this.state.backgroundTasks > 0 && method === 'session/update') {
      const kind = p.update?.sessionUpdate
      if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk' || kind === 'tool_call') {
        this.state.phase = '生成中'
        this.startActivityMonitor(true)
      }
    }
    if (!this.replay && this.state.phase === '生成中') this.touchActivity()
    this.adapter.event(method, p, !!this.replay)
  }
  private receive(e: AdapterEvent) {
    if (e.type === 'limits') return this.onRateLimits?.(e.limits)
    if (e.type === 'stream') {
      if (!this.replay && !e.thought) this.turnHadAssistantOutput = true
      return this.stream(e.text, e.id, e.thought)
    }
    this.flushText()
    const s = this.state
    switch (e.type) {
      case 'message': this.log.push(e.message); break
      case 'text':
        if (e.separate && e.text && this.log.at(-1)?.text) this.log.push({ kind: e.kind, text: e.text, id: e.id })
        else this.delta(e.kind, e.text, e.id, e.replace)
        break
      case 'image': {
        const last = this.log.at(-1)
        const row: Message = last?.kind === e.kind && last.id === e.id ? last : { kind: e.kind, text: '', id: e.id }
        if (typeof e.image === 'function') (row.historyImages ??= []).push(e.image)
        else row.images = [...row.images ?? [], e.image]
        if (row !== last) this.log.push(row)
        break
      }
      case 'thought': this.thought(e.text, e.id, true); break
      case 'tool': this.tool(e.id, e.title, e.status, e.detail); break
      case 'commands': this.setCommands(e.items); break
      case 'usage':
        s.usage = e.text
        if (!this.replay && s.phase === '生成中') this.onQuotaStep?.()
        break
      case 'started': this.turn = e.id; s.phase = '生成中'; this.startActivityMonitor(); break
      case 'finished':
        this.finishThoughtTiming()
        this.lastTurn = e.id
        if (e.error) this.note(e.error, 'error')
        else if (e.interrupted) this.note('已中断')
        this.turn = ''; s.unread = true
        this.pendingDrain = !e.error && !e.interrupted
        this.finishRun()
        break
    }
  }

  private async connect(prepared?: Rpc) {
    if (this.connected && this.rpc) return this.rpc
    const s = this.state
    const rpc = this.rpc = prepared ?? this.acquire?.() ?? new Rpc(this.harness, this.cwd)
    rpc.onEvent = (method, p) => { if (this.rpc === rpc) batch(() => this.event(method, p)) }
    rpc.onRequest = (method, p) => {
      const id = p.sessionId ?? p.threadId
      if (this.rpc !== rpc || (s.id && id && id !== s.id)) return
      const result = permission(method, p)
      if (!result) this.note(`当前客户端不支持交互：${method}`, 'error')
      return result
    }
    rpc.onExit = error => {
      if (this.rpc !== rpc) return
      this.flushText(); this.replay = undefined
      this.stopActivityMonitor(); this.stopTranscriptWatch()
      this.connected = false
      this.rpc = undefined
      if (s.rewindStage) return
      if (s.phase === '生成中' || !s.phase) this.note(error.message, 'error')
      this.cancelRequested = false
      s.phase = ''; s.phaseHint = ''; this.turn = ''
    }
    await rpc.init()
    if (this.rpc !== rpc) throw Error('连接已关闭')
    if (s.id) { this.tools.clear(); this.replay = [] }
    const lastTurn = await this.adapter.connect(rpc, this.replay, this.preview?.signal)
    if (!s.id || this.rpc !== rpc) throw Error('无法建立会话')
    this.lastTurn = lastTurn
    if (this.replay) { s.messages = this.replay; this.replay = undefined }
    this.connected = true
    this.watchTranscript()
    return rpc
  }
  private finishRun() {
    this.stopActivityMonitor()
    this.cancelRequested = false
    this.state.phase = ''
    this.state.phaseHint = ''
    if (this.pendingDrain || this.pendingForceSend) {
      this.pendingDrain = false
      this.pendingForceSend = false
      queueMicrotask(() => this.drainQueue())
    }
  }
  private async run(action: (rpc: Rpc, generation: number) => Promise<void>, handoff?: Rpc) {
    if (this.state.phase && !handoff) return
    const generation = ++this.generation
    this.cancelRequested = false
    this.state.phaseHint = ''
    if (!handoff) this.state.phase = this.connected ? '处理中' : '连接中'
    try {
      const rpc = handoff ?? await this.connect()
      if (generation === this.generation) await action(rpc, generation)
    } catch (e) {
      if (generation !== this.generation) return
      this.flushText(); this.replay = undefined
      this.note(String(e), 'error')
      if (!this.connected) this.close()
    } finally {
      if (generation === this.generation) {
        this.flushText()
        if (!this.turn) this.finishRun()
      }
    }
  }
  async resume() {
    const s = this.state
    if (s.phase) return
    if (!s.id || s.messages.length || this.connected) return this.run(async () => {})
    const controller = this.preview = new AbortController()
    void this.adapter.preview?.(controller.signal).then(rows => {
      if (!controller.signal.aborted && !s.messages.length) s.recent = rows
    }).catch(() => { /* Full replay remains authoritative. */ })
    try { await this.run(async () => {}) }
    finally { if (this.preview === controller) this.clearPreview() }
  }
  private clearPreview() {
    this.preview?.abort(); this.preview = undefined
    if (this.state.recent.length) this.state.recent = []
  }
  async options(kind: Setting) {
    await this.run(async rpc => { await this.adapter.options?.(rpc, kind) })
    return this.state[`${kind}s` as const]
  }
  select(kind: Setting, value: string) {
    return this.run(async rpc => {
      await this.adapter.select(rpc, kind, value)
      if (this.rpc === rpc) this.state[kind] = value
    })
  }
  async rename(rawTitle: string) {
    const title = oneLine(rawTitle).slice(0, 180)
    if (!title) throw Error('会话名称不能为空')
    await this.adapter.rename(this.rpc, title)
    this.state.title = title
  }
  async compact() {
    if (this.adapter.compact) await this.run(async rpc => { await this.adapter.compact?.(rpc) })
  }
  async rewind(index: number) {
    const s = this.state, prompt = s.messages[index]
    if (s.phase || !s.id || !this.connected || !this.rpc || prompt?.kind !== 'user') throw Error('请等待会话就绪后再回退')
    s.phase = '回退中'
    try {
      const result = await this.adapter.rewind(this.rpc, index, this.lastTurn, this.reloadAfterCommit)
      if (result === 'reloaded') return
      this.lastTurn = prompt.previousTurn
      s.messages.splice(index); s.usage = ''; s.todos = []; this.tools.clear()
    } finally { s.phase = '' }
  }
  private reloadAfterCommit: ReloadAfterCommit = async (warmup, execute) => {
    const s = this.state, generation = this.generation
    const next = this.acquire?.() ?? new Rpc(this.harness, this.cwd)
    const controller = this.rewindController = new AbortController()
    void next.init().then(() => warmup(next)).catch(() => {})
    s.rewindStage = 'pending'; s.phase = `正在打开 ${labels[this.harness]} 回退菜单`
    try {
      try {
        await execute(controller.signal, () => {
          s.rewindStage = 'committed'; s.phase = '正在提交回退'
          this.rpc?.close(); this.rpc = undefined; this.connected = false
        })
      } finally {
        // Once committed, re-read history even if the native TUI timed out.
        if (this.state.rewindStage === 'committed' && generation === this.generation) {
          s.phase = '正在核对历史'; s.usage = ''; s.todos = []
          await this.connect(next).catch(e => { this.close(); throw e })
        }
      }
    } finally {
      if (this.rpc !== next) next.close()
      this.rewindController = undefined; s.rewindStage = ''
    }
  }
  async redo() {
    const s = this.state
    if (!this.adapter.redo || s.phase || !s.revertID) throw Error('当前没有可恢复的回退')
    s.phase = '恢复中'
    try {
      await this.adapter.redo()
      this.close(); s.phase = '恢复中'
      await this.connect().catch(e => { this.close(); throw e })
    } finally { s.phase = '' }
  }

  send(text: string, images: Photo[] = []) {
    if (this.harness === 'agy' && this.connected && this.rpc && this.state.backgroundTasks > 0 && !this.state.phase) {
      return this.submit({ text, images }, this.rpc)
    }
    return this.submit({ text, images })
  }
  private submit(input: Input, handoff?: Rpc) {
    return this.run(async (rpc, generation) => {
      const s = this.state
      if (!handoff && s.title === '新会话') s.title = oneLine(input.text).slice(0, 70) || '图片'
      if (this.adapter.beforeSend && s.revertID) {
        await this.adapter.beforeSend()
        if (generation !== this.generation || this.rpc !== rpc) return
      }
      const baseline = s.id ? this.adapter.inspectActiveTranscript?.(s.id) : undefined
      this.turnBaseStep = baseline?.lastStepIndex ?? -1
      this.turnHadAssistantOutput = false
      s.phase = '生成中'; s.phaseHint = ''
      this.startActivityMonitor(!!handoff)
      this.log.push({ kind: 'user', ...input, previousTurn: this.lastTurn })
      const prompt = this.log.at(-1)!
      const result = await this.adapter.send(rpc, input)
      if (generation !== this.generation || this.rpc !== rpc) return
      if ('turnID' in result) {
        prompt.turnID = result.turnID
        this.onMessageChange?.(s.messages.indexOf(prompt))
        if (s.phase) {
          this.turn = result.turnID
          if (this.cancelRequested) this.adapter.stop(rpc, this.turn)
        }
        return
      }
      this.flushText()
      s.backgroundTasks = 0
      const file = s.id && this.adapter.transcriptPath?.(s.id)
      if (file) {
        this.transcriptSig = fileSig(file)
        this.transcriptQuietUntil = Date.now() + this.transcriptGraceMs
        if (!this.transcriptWatcher) this.watchTranscript()
      }
      const transcriptError = this.adapter.afterPrompt?.()
      const error = result.error || transcriptError || result.abnormal
      if (result.interrupted) this.note('已中断')
      else if (error) this.note(error, 'error')
      else this.pendingDrain = true
      s.unread = true
    }, handoff)
  }
  enqueue(text: string, images: Photo[] = []) {
    if (!this.state.phase) return this.send(text, images)
    const id = crypto.randomUUID()
    this.queuedPayloads.set(id, { text, images })
    this.state.queued.push({ id, text, imageCount: images.length })
  }
  async steer(text: string, images: Photo[] = []) {
    const s = this.state, rpc = this.rpc, turn = this.turn, generation = this.generation
    if (!s.phase) return this.send(text, images)
    if (rpc && s.id) {
      const delivery = this.adapter.steer(rpc, { text, images }, turn)
      if (delivery === 'handoff') return this.submit({ text, images }, rpc)
      const result = await delivery
      if (generation !== this.generation || this.rpc !== rpc) return
      if (result === 'injected') this.log.push({ kind: 'user', text, images, turnID: turn })
      if (result !== 'fallback') return
      if (!s.phase) return this.send(text, images)
    }
    // Native delivery failed: put the prompt first and cancel the active turn.
    const id = crypto.randomUUID()
    this.queuedPayloads.set(id, { text, images })
    s.queued.unshift({ id, text, imageCount: images.length })
    this.pendingForceSend = true
    if (s.phase === '生成中' && !this.cancelRequested) {
      this.stop()
      s.phaseHint = '正在中断当前回合并插入新消息…'
    }
  }
  async steerQueued(id: string) {
    const q = this.state.queued
    const idx = q.findIndex(item => item.id === id)
    if (idx < 0) return
    const [item] = q.splice(idx, 1)
    const payload = this.queuedPayloads.get(item.id) ?? { text: item.text, images: [] }
    this.queuedPayloads.delete(item.id)
    await this.steer(payload.text, payload.images)
  }
  unqueue(id?: string) {
    const q = this.state.queued
    if (!q.length) return
    const idx = id ? q.findIndex(item => item.id === id) : q.length - 1
    if (idx < 0) return
    const [removed] = q.splice(idx, 1)
    this.queuedPayloads.delete(removed.id)
  }
  private drainQueue() {
    if (this.state.phase || this.turn || !this.state.queued.length) return
    const next = this.state.queued.shift()!
    const payload = this.queuedPayloads.get(next.id) ?? { text: next.text, images: [] }
    this.queuedPayloads.delete(next.id)
    void this.send(payload.text, payload.images)
  }
  async reload(options?: { preserveGroup?: boolean }) {
    const id = this.state.id
    this.close(options)
    if (!id) return
    this.state.id = id
    await this.run(async () => {})
  }
  stop(preserveGroup = false) {
    if (!this.state.phase) return
    if (this.rewindController) {
      if (this.state.rewindStage === 'pending') this.rewindController.abort(Error('已取消回退'))
      return
    }
    if (this.state.phase !== '生成中') return this.close({ preserveGroup })
    if (this.cancelRequested) {
      const id = this.state.id
      this.close({ preserveGroup })
      this.note(preserveGroup ? '已强制断开当前会话（尽量保留后台进程）' : '已强制断开当前任务')
      if (id) {
        this.state.id = id
        void this.run(async () => {})
      }
      return
    }
    this.cancelRequested = true
    this.state.phaseHint = '正在取消 · 再按 Esc 强制断开'
    if (this.rpc) this.adapter.stop(this.rpc, this.turn)
  }
  close(options?: { preserveGroup?: boolean }) {
    this.dismissSide()
    if (this.state.rewindStage === 'pending') this.rewindController?.abort()
    this.clearPreview()
    this.stopActivityMonitor()
    this.stopTranscriptWatch()
    this.flushText(); this.replay = undefined
    this.discovery?.abort(); this.discovery = undefined; this.state.commandStatus = ''
    this.generation++; this.connected = false; this.turn = ''; this.cancelRequested = false; this.pendingDrain = false; this.pendingForceSend = false
    this.state.phase = ''; this.state.phaseHint = ''; this.state.backgroundTasks = 0
    this.rpc?.close(options); this.rpc = undefined
  }
}
