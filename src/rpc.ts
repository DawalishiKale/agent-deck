import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import pkg from '../package.json'

export const harnesses = ['codex', 'agy', 'opencode'] as const
export type Harness = typeof harnesses[number]
export const labels = { codex: 'Codex', agy: 'AGY', opencode: 'OpenCode' }
export const commands = {
  codex: ['app-server'],
  agy: ['acp', '--dangerously-skip-permissions', '--sandbox=false'],
  opencode: ['acp'],
}
// Protocol extensions vary by harness and version. Only consume recognized fields.
export type Payload = Record<string, any>
type Pending = { resolve: (p: Payload) => void; reject: (e: Error) => void }

export class Rpc {
  private child
  private sequence = 0
  private pending = new Map<number, Pending>()
  private keyed = new Map<string, number>()
  private closed = false
  private stderr = ''
  experimentalApi = false
  onEvent = (_method: string, _params: Payload) => {}
  onRequest = (_method: string, _params: Payload): Payload | undefined => undefined
  onExit = (_error: Error) => {}

  constructor(readonly harness: Harness, readonly cwd: string) {
    this.child = spawn(harness, commands[harness], { cwd, stdio: 'pipe', detached: true })
    const fail = (e: Error) => this.end(e)
    this.child.once('error', fail)
    this.child.stdin.on('error', fail)
    this.child.stderr.setEncoding('utf8').on('data', s => { this.stderr = (this.stderr + s).slice(-480) })
    this.child.once('exit', code => this.end(new Error(`${harness} 已退出 (${code}) ${this.stderr.trim()}`)))
    createInterface({ input: this.child.stdout }).on('line', line => {
      let msg: Payload
      try { msg = JSON.parse(line) } catch { return }
      if (!msg || this.closed) return
      try {
        if (msg.method && msg.id != null) {
          const result = this.onRequest(msg.method, msg.params ?? {})
          this.write(result ? { id: msg.id, result } : {
            id: msg.id, error: { code: -32601, message: `Unsupported request: ${msg.method}` },
          })
        } else if (msg.method) this.onEvent(msg.method, msg.params ?? {})
        else {
          const task = this.pending.get(msg.id)
          this.pending.delete(msg.id)
          if (msg.error) task?.reject(new Error(msg.error.message || `RPC ${msg.error.code}`))
          else task?.resolve(msg.result ?? {})
        }
      } catch (e) { this.end(new Error(`处理 ${msg.method} 失败: ${e}`)) }
    })
  }

  private write(msg: Payload) {
    if (this.closed) throw new Error(`${this.harness} 已断开`)
    if (this.harness !== 'codex') msg.jsonrpc = '2.0'
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  get pendingCount() { return this.pending.size }

  notify(method: string, params: Payload) { this.write({ method, params }) }

  async call(method: string, params: Payload, timeout = 30000, supersedeKey?: string): Promise<Payload> {
    const id = ++this.sequence
    let timer: ReturnType<typeof setTimeout> | undefined
    if (supersedeKey) {
      const prevId = this.keyed.get(supersedeKey)
      if (prevId != null) {
        const prev = this.pending.get(prevId)
        this.pending.delete(prevId)
        prev?.resolve({ superseded: true })
      }
      this.keyed.set(supersedeKey, id)
    }
    try {
      return await new Promise<Payload>((resolve, reject) => {
        this.pending.set(id, { resolve, reject })
        if (timeout) timer = setTimeout(() => reject(new Error(`${method} 超时`)), timeout)
        this.write({ id, method, params })
      })
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
      if (supersedeKey && this.keyed.get(supersedeKey) === id) this.keyed.delete(supersedeKey)
    }
  }

  private initialized?: Promise<Payload>
  init() { return this.initialized ??= this.initialize() }
  private async initialize() {
    const clientInfo = { name: 'agent-deck', version: pkg.version }
    if (this.harness === 'codex') {
      let result: Payload
      try {
        result = await this.call('initialize', { clientInfo, capabilities: { experimentalApi: true } })
        this.experimentalApi = true
      } catch {
        result = await this.call('initialize', { clientInfo })
      }
      this.notify('initialized', {})
      return result
    }
    return this.call('initialize', { clientInfo, protocolVersion: 1, clientCapabilities: {} })
  }

  private end(error?: Error, preserveGroup = false) {
    if (this.closed) return
    this.closed = true
    for (const task of this.pending.values()) task.reject(error ?? new Error('已关闭'))
    this.pending.clear()
    this.keyed.clear()
    this.child.stdin.end()
    const p = this.child
    if (p.pid && p.exitCode == null && p.signalCode == null) {
      const kill = (signal: NodeJS.Signals) => {
        if (p.exitCode != null || p.signalCode != null) return
        if (preserveGroup) { try { p.kill(signal) } catch { /* exited */ } return }
        try { process.kill(-p.pid!, signal) } catch { p.kill(signal) }
      }
      setTimeout(() => kill('SIGTERM'), 500).unref()
      setTimeout(() => kill('SIGKILL'), 2500).unref()
    }
    if (error) this.onExit(error)
  }
  close(options?: { preserveGroup?: boolean }) { this.end(undefined, !!options?.preserveGroup) }
}
