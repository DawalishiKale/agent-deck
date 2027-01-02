import { nativeCommands } from '../commands'
import { oneLine } from '../history'
import { deferredPhoto, fromBlock, imageBlock } from '../images'
import type { Payload, Rpc } from '../rpc'
import type { Message, Setting } from '../session'
import { choices, type AdapterContext, type Capabilities, type Input, type SendResult } from './types'

export abstract class AcpAdapter {
  abstract readonly capabilities: Capabilities
  private configKeys = new Map<Setting, string>()
  constructor(protected readonly ctx: AdapterContext) {}

  protected async load(rpc: Rpc, id: string, _replay?: Message[]) {
    return rpc.call(id ? 'session/load' : 'session/new', {
      cwd: this.ctx.cwd, mcpServers: [], ...(id ? { sessionId: id } : {}),
    }, 90000)
  }
  async connect(rpc: Rpc, replay?: Message[]) {
    const { state } = this.ctx
    this.configKeys.clear()
    const data = await this.load(rpc, state.id, replay)
    if (!this.ctx.active(rpc)) throw Error('连接已关闭')
    state.id = data.sessionId || state.id
    this.configure(data)
    return undefined
  }
  private configure(data: Payload) {
    const s = this.ctx.state
    if (data.models) { s.models = choices(data.models.availableModels); s.model = data.models.currentModelId }
    if (data.modes) { s.modes = choices(data.modes.availableModes); s.mode = data.modes.currentModeId }
    if (data.configOptions) { s.effort = ''; s.efforts = []; this.configKeys.delete('effort') }
    for (const opt of data.configOptions ?? []) {
      if (opt.category === 'model' || opt.id === 'model') {
        this.configKeys.set('model', opt.id); s.models = choices(opt.options); s.model = opt.currentValue
      } else if (opt.category === 'mode' || opt.id === 'mode') {
        this.configKeys.set('mode', opt.id); s.modes = choices(opt.options); s.mode = opt.currentValue
      } else if (opt.category === 'thought_level' || opt.id === 'effort') {
        this.configKeys.set('effort', opt.id); s.efforts = choices(opt.options); s.effort = opt.currentValue
      }
    }
  }
  async select(rpc: Rpc, kind: Setting, value: string) {
    const sessionId = this.ctx.state.id, configId = this.configKeys.get(kind)
    const data = configId ? await rpc.call('session/set_config_option', { sessionId, configId, value }) :
      await rpc.call(`session/set_${kind}`, { sessionId, [`${kind}Id`]: value })
    if (this.ctx.active(rpc)) this.configure(data)
  }
  async send(rpc: Rpc, { text, images }: Input): Promise<SendResult> {
    const blocks = images.map(image => imageBlock(image, false))
    const prompt = text ? [{ type: 'text', text }, ...blocks] : blocks
    const result = await rpc.call('session/prompt', { sessionId: this.ctx.state.id, prompt }, 0, 'session/prompt')
    if (result?.superseded) return {}
    if (result?.stopReason === 'cancelled') return { interrupted: true }
    const error = typeof result?.error === 'string' ? result.error : result?.error?.message
    if (error) return { error: String(error) }
    if (result?.stopReason && result.stopReason !== 'end_turn') return { abnormal: `生成异常结束 (${result.stopReason})` }
    return {}
  }
  stop(rpc: Rpc) { rpc.notify('session/cancel', { sessionId: this.ctx.state.id }) }

  protected separatePrompts = false
  event(method: string, p: Payload, replay: boolean) {
    const { state: s, emit } = this.ctx
    if (method === 'error' && !p.willRetry && p.error?.message) emit({ type: 'message', message: { kind: 'error', text: p.error.message } })
    if (method !== 'session/update') return
    const u = p.update, id = u.messageId
    switch (u.sessionUpdate) {
      case 'agent_thought_chunk':
        if (this.capabilities.thinking) emit({ type: 'stream', text: u.content?.text, id, thought: true })
        break
      case 'agent_message_chunk': case 'user_message_chunk': {
        const kind = u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'user'
        if (kind === 'assistant' && u.content?.type === 'text') return emit({ type: 'stream', text: u.content.text, id })
        if (u.content?.type !== 'image') {
          return emit({ type: 'text', kind, text: u.content?.text, id, separate: replay && this.separatePrompts && kind === 'user' && !id })
        }
        const image = replay && typeof u.content.data === 'string' ? deferredPhoto(u.content.data) : fromBlock(u.content)
        if (image) emit({ type: 'image', kind, id, image })
        else emit({ type: 'text', kind, id, text: '[图片不可用]' })
        break
      }
      case 'tool_call': case 'tool_call_update': {
        const detail = u.content?.map((c: Payload) => c.type === 'diff' ? `${c.path}\n${c.newText}` : c.content?.text).filter(Boolean).join('\n')
        const command = u.rawInput?.command
        emit({ type: 'tool', id: u.toolCallId, title: typeof command === 'string' ? '$ ' + command : u.title, status: u.status, detail })
        break
      }
      case 'session_info_update': if (u.title) s.title = oneLine(u.title); break
      case 'current_mode_update': s.mode = u.currentModeId; break
      case 'config_option_update': this.configure(u); break
      case 'usage_update': emit({ type: 'usage', text: `${u.used.toLocaleString()} / ${u.size.toLocaleString()}` }); break
      case 'available_commands_update': emit({ type: 'commands', items: nativeCommands(u.availableCommands) }); break
      case 'error': {
        const msg = typeof u.error === 'string' ? u.error : u.error?.message ?? u.message
        if (msg) emit({ type: 'message', message: { kind: 'error', text: String(msg) } })
        break
      }
      case 'plan': s.todos = u.entries.map((e: Payload) => `${e.status === 'completed' ? '✓' : e.status === 'in_progress' ? '●' : '○'} ${e.content}`)
    }
  }
}
