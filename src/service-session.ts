import { createEffect, createRoot } from 'solid-js'
import type { Socket } from 'node:net'
import { Session, type Message } from './session'
import { decodePhoto, encodeMessage, write, type Operation, type Target } from './service-wire'
import type { Payload } from './rpc'
import type { Catalog } from './history'
import type { Quota } from './quota'

// One execution owner per native conversation. Subscribers have independent
// tab keys, drafts, scroll positions and selection, even across terminals.
export class HostedSession {
  readonly tab: Session
  readonly subscribers = new Map<Socket, Set<string>>()
  private dispose: () => void
  private timer?: ReturnType<typeof setTimeout>
  private dirty = new Set<number>()
  private messages?: Message[]
  private count = 0
  private meta = ''
  private recent?: Message[]
  idleSince = Date.now()

  constructor(target: Target, catalog: Catalog, quota?: Quota) {
    const tab = this.tab = new Session(target.harness, target.cwd)
    const s = tab.state
    s.id = target.id; s.title = target.title
    tab.acquire = () => catalog.take(tab.cwd)
    tab.onMessageChange = i => { if (i >= 0) { this.dirty.add(i); this.schedule() } }
    tab.onQuotaStep = () => {
      if (quota) void quota.refresh(tab.cwd, 'turn', s.id)
      this.broadcast({ step: true })
    }
    tab.onRateLimits = patch => { quota?.rateLimits(patch); this.broadcast({ limits: patch }) }
    this.dispose = createRoot(dispose => {
      let generating = false
      createEffect(() => {
        const active = s.phase === '生成中'
        if (generating && !active) { catalog.invalidate(); tab.onQuotaStep?.() }
        generating = active
        if (!s.phase) this.idleSince = Date.now()
      })
      createEffect(() => {
        // Track only metadata, history replacement and the streaming tail.
        // Non-tail tool completions are explicitly marked by Session.
        this.metadata()
        void s.recent
        const last = s.messages.at(-1)
        if (last) {
          void last.text; void last.images; void last.thoughts?.at(-1)?.text
        }
        this.schedule()
      })
      return dispose
    })
  }

  private metadata() {
    const { id, title, phase, phaseHint, generationStartedAt, backgroundTasks, model, mode, usage, models, modes, effort, efforts, commands,
      commandStatus, panels, todos, revertID, rewindStage, queued } = this.tab.state
    return JSON.stringify({ id, title, phase, phaseHint, generationStartedAt, backgroundTasks, model, mode, usage, models, modes, effort, efforts,
      commands, commandStatus, panels, todos, revertID, rewindStage, queued })
  }
  private broadcast(frame: Payload) {
    for (const [socket, keys] of this.subscribers) for (const key of keys) write(socket, { key, ...frame })
  }
  private schedule() {
    if (!this.timer && this.subscribers.size) this.timer = setTimeout(() => this.flush(), 8)
  }
  flush(force = false) {
    clearTimeout(this.timer); this.timer = undefined
    if (!this.subscribers.size) return
    const { messages, recent } = this.tab.state
    const meta = this.metadata(), frame: Payload = {}
    if (force || this.meta !== meta) frame.state = JSON.parse(meta)
    if (this.recent !== recent) frame.recent = recent.map(encodeMessage)
    if (messages !== this.messages) frame.messages = messages.map(encodeMessage)
    else {
      // The previous tail can have received a final delta just before a new item arrived.
      for (let i = Math.max(0, this.count - 1); i < messages.length; i++) this.dirty.add(i)
      if (this.count !== messages.length) frame.length = messages.length
      if (this.dirty.size) frame.rows = [...this.dirty].filter(i => i < messages.length).map(i => [i, encodeMessage(messages[i])])
    }
    this.messages = messages; this.count = messages.length; this.recent = recent; this.meta = meta
    this.dirty.clear()
    if (Object.keys(frame).length) this.broadcast(frame)
  }
  attach(socket: Socket, key: string) {
    const keys = this.subscribers.get(socket) ?? new Set<string>()
    if (keys.has(key)) return
    const { messages, recent } = this.tab.state
    if (this.subscribers.size) this.flush()
    else {
      this.messages = messages; this.count = messages.length; this.recent = recent
      this.meta = this.metadata(); this.dirty.clear()
    }
    keys.add(key); this.subscribers.set(socket, keys)
    write(socket, { key, state: JSON.parse(this.meta), messages: messages.map(encodeMessage), recent: recent.map(encodeMessage) })
  }
  release(socket: Socket, key?: string) {
    const keys = this.subscribers.get(socket)
    if (!keys) return
    if (key) keys.delete(key)
    if (!key || !keys.size) this.subscribers.delete(socket)
    this.idleSince = Date.now()
  }
  async execute(op: Operation, data: Payload) {
    const tab = this.tab, s = tab.state
    if (op === 'stop') return tab.stop(!!data.preserveGroup)
    if (op === 'reload') return tab.reload({ preserveGroup: !!data.preserveGroup })
    if (op === 'enqueue') {
      s.showThinking = data.thinking
      return tab.enqueue(data.text, data.images.map(decodePhoto))
    }
    if (op === 'steer') {
      s.showThinking = data.thinking
      return tab.steer(data.text, data.images.map(decodePhoto))
    }
    if (op === 'steerQueued') return tab.steerQueued(data.id)
    if (op === 'unqueue') return tab.unqueue(data.id)
    if (op === 'loadCommands') return tab.loadCommands()
    if (op === 'rename') return tab.rename(data.title)
    if (op === 'resume') {
      if (!s.phase && !tab.ready && (s.id || !data.attachOnly)) await tab.resume()
      return
    }
    if (s.phase) throw Error('该会话正在另一个终端执行任务')
    switch (op) {
      case 'send':
        s.showThinking = data.thinking
        return tab.send(data.text, data.images.map(decodePhoto))
      case 'options': return tab.options(data.kind)
      case 'select': return tab.select(data.kind, data.value)
      case 'compact': return tab.compact()
      case 'rewind': {
        const m = s.messages[data.index]
        if (!m || s.messages.length !== data.length || m.text !== data.text) throw Error('会话已变化，请重新选择提问')
        return tab.rewind(data.index)
      }
      case 'redo': return tab.redo()
      default: throw Error('未知服务命令')
    }
  }
  close() {
    this.dispose(); clearTimeout(this.timer); this.tab.close(); this.subscribers.clear()
  }
}
