import { spawn } from 'node:child_process'
import { createConnection, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { batch } from 'solid-js'
import { Session, type Setting, type Choice } from './session'
import type { Entry } from './history'
import type { Harness, Payload } from './rpc'
import type { Photo } from './images'
import { decodeMessage, encodePhoto, endpoint, protocol, receive, write, type Command, type Operation, type Target } from './service-wire'

export class DeckClient {
  private seq = 0
  private pending = new Map<number, PromiseWithResolvers<any>>()
  readonly tabs = new Map<string, RemoteSession>()
  private closing = false
  serverVersion?: string
  constructor(private socket: Socket) {
    receive(socket, frame => {
      if (frame.key) return this.tabs.get(frame.key)?.apply(frame)
      const task = this.pending.get(frame.seq)
      this.pending.delete(frame.seq)
      if (frame.error) task?.reject(Error(frame.error)); else task?.resolve(frame.result)
    })
    socket.on('close', () => {
      const error = Error('Deck 服务连接已断开，使用 /restart 重新连接')
      for (const pending of this.pending.values()) pending.reject(error)
      this.pending.clear()
      if (!this.closing) for (const tab of this.tabs.values()) tab.failed(error)
    })
  }
  async call(command: Command, data: Payload = {}, target?: Target) {
    if (this.closing || this.socket.destroyed) throw Error('Deck 服务未连接，请执行 /restart')
    const seq = ++this.seq, task = Promise.withResolvers<any>()
    this.pending.set(seq, task)
    write(this.socket, { command, data, seq, target })
    return task.promise
  }
  async status() {
    this.socket.setTimeout(3000, () => this.socket.destroy())
    try {
      const result = await this.call('status')
      if (result.protocol !== protocol) throw Error('协议不匹配，请运行 deck service restart')
      this.serverVersion = typeof result.version === 'string' ? result.version : ''
      return result
    } finally { this.socket.setTimeout(0) }
  }
  close() { this.closing = true; this.socket.end() }
}

const TRANSIENT_CONNECT_ERRORS = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'])

function isTransientHandshakeError(error: unknown) {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code && TRANSIENT_CONNECT_ERRORS.has(code)) return true
  return error.message.includes('服务正在停止') || error.message.includes('服务连接已断开')
}

export async function discover() {
  const path = endpoint()
  const socket = createConnection(path)
  const ok = await new Promise<boolean>((resolve, reject) => {
    socket.once('connect', () => resolve(true))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code && TRANSIENT_CONNECT_ERRORS.has(error.code)) resolve(false)
      else reject(error)
    })
  })
  if (!ok) return
  const client = new DeckClient(socket)
  try { await client.status(); return client } catch (error) {
    client.close()
    if (isTransientHandshakeError(error)) return
    throw error
  }
}

export const isCompiled = import.meta.dir.startsWith('/$bunfs/')

export async function ensure() {
  const found = await discover()
  if (found) return found
  const path = endpoint(), deadline = Date.now() + 8000
  const { AGENT_DECK_RESTART, AGENT_DECK_CWD, ...env } = process.env
  const lockArgs = isCompiled
    ? ['-n', '-F', path + '.lock', process.execPath, 'service', 'serve']
    : ['-n', '-F', path + '.lock', process.execPath, join(import.meta.dir, 'service-host.ts')]
  let next = 0, failure: Error | undefined
  while (Date.now() < deadline) {
    if (Date.now() >= next) {
      const child = spawn('flock', lockArgs, {
        cwd: isCompiled ? homedir() : join(import.meta.dir, '..'), detached: true, stdio: 'ignore', env,
      })
      child.once('error', error => { failure = error })
      child.unref()
      next = Date.now() + 500
    }
    await delay(35)
    if (failure) throw failure
    const client = await discover()
    if (client) return client
  }
  throw Error('Deck 后台服务启动超时，可用 deck --standalone 独立运行')
}

export async function manageService(action: string) {
  if (!['status', 'start', 'stop', 'restart'].includes(action)) throw Error('用法：deck service status|start|stop|restart')
  let client = await discover()
  try {
    if (client && (action === 'stop' || action === 'restart')) {
      await client.call('shutdown')
      client.close(); client = undefined
    }
    if (action === 'start' || action === 'restart') client ??= await ensure()
    if (!client) return console.log('Deck 服务未运行')
    const s = await client.status()
    console.log(`Deck 服务运行中${s.version ? ` (v${s.version})` : ''} · PID ${s.pid} · ${s.clients} 个前端 · ${s.sessions} 个托管会话 · ${s.active} 个任务`)
    console.log(endpoint())
  } finally { client?.close() }
}

export class RemoteSession extends Session {
  restored = false
  constructor(readonly client: DeckClient, harness: Harness, cwd: string, entry?: Entry) {
    super(harness, cwd, entry)
    this.serviceKey = crypto.randomUUID()
  }
  private target(): Target {
    return { key: this.serviceKey!, id: this.state.id, title: this.state.title, harness: this.harness, cwd: this.cwd }
  }
  apply(frame: Payload) {
    const s = this.state
    batch(() => {
      if (frame.state) {
        if (s.phase === '生成中' && !frame.state.phase) s.unread = true
        Object.assign(s, frame.state)
      }
      if (frame.recent) s.recent = frame.recent.map(decodeMessage)
      if (frame.messages) s.messages = frame.messages.map(decodeMessage)
      if (frame.length != null && frame.length < s.messages.length) s.messages.splice(frame.length)
      for (const [i, message] of frame.rows ?? []) {
        const old = s.messages[i], row = decodeMessage(message)
        if (!old || old.kind !== row.kind || old.id !== row.id) s.messages[i] = row
        else Object.assign(old, row)
      }
      if (frame.step) this.onQuotaStep?.()
      if (frame.limits) this.onRateLimits?.(frame.limits)
    })
  }
  failed(error: Error) {
    this.state.phase = ''; this.state.rewindStage = ''
    if (this.state.messages.at(-1)?.text !== error.message) this.state.messages.push({ kind: 'error', text: error.message })
  }
  private async request(op: Operation, data: Payload = {}) {
    const target = this.target()
    this.client.tabs.set(target.key, this)
    if (op !== 'stop' && op !== 'reload' && op !== 'enqueue' && op !== 'steer' && op !== 'steerQueued' && op !== 'unqueue' && op !== 'loadCommands' && op !== 'rename' && !this.state.phase) this.state.phase = '连接中'
    try { return await this.client.call(op, data, target) }
    catch (error) {
      if (!this.client.tabs.has(target.key)) return
      if (this.state.phase === '连接中') this.state.phase = ''
      if (op === 'rewind' || op === 'redo' || op === 'rename') throw error
      this.state.messages.push({ kind: 'error', text: String(error) })
    }
  }
  override async resume() { await this.request('resume') }
  override async reload(options?: { preserveGroup?: boolean }) { await this.request('reload', { preserveGroup: options?.preserveGroup }) }
  async reattach() { await this.request('resume', { attachOnly: true }) }
  override async loadCommands() { await this.request('loadCommands') }
  override async send(text: string, images: Photo[] = []) {
    const thinking = this.state.showThinking ?? (this.state.thinkingDisplay === 'off' ? false : undefined)
    await this.request('send', { text, images: images.map(encodePhoto), thinking })
  }
  override async enqueue(text: string, images: Photo[] = []) {
    const thinking = this.state.showThinking ?? (this.state.thinkingDisplay === 'off' ? false : undefined)
    await this.request('enqueue', { text, images: images.map(encodePhoto), thinking })
  }
  override async steer(text: string, images: Photo[] = []) {
    const thinking = this.state.showThinking ?? (this.state.thinkingDisplay === 'off' ? false : undefined)
    await this.request('steer', { text, images: images.map(encodePhoto), thinking })
  }
  override async steerQueued(id: string) { await this.request('steerQueued', { id }) }
  override unqueue(id?: string) { void this.request('unqueue', { id }) }
  override async options(kind: Setting): Promise<Choice[]> { return (await this.request('options', { kind })) ?? [] }
  override async select(kind: Setting, value: string) { await this.request('select', { kind, value }) }
  override async rename(title: string) {
    await this.request('rename', { title })
    this.state.title = title.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim().slice(0, 180)
  }
  override async compact() { await this.request('compact') }
  override async rewind(index: number) {
    const { messages } = this.state
    await this.request('rewind', { index, length: messages.length, text: messages[index]?.text })
  }
  override async redo() { await this.request('redo') }
  override stop(preserveGroup = false) { if (this.state.phase) void this.request('stop', { preserveGroup }) }
  override close() {
    this.dismissSide()
    if (this.client.tabs.delete(this.serviceKey!)) void this.client.call('release', {}, this.target()).catch(() => {})
  }
}
