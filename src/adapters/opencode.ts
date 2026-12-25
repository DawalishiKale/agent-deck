import { openCodePrompt } from '../manage'
import { openCodeAPI, recentMessages, revertBoundary } from '../opencode-api'
import type { Rpc } from '../rpc'
import type { Message } from '../session'
import { AcpAdapter } from './acp'
import type { HarnessAdapter, Input, SteerResult } from './types'

const SIDE_INSTRUCTIONS = [
  'The user is asking a quick side question about the conversation so far.',
  'Answer directly and concisely in markdown from what you already know, in the user\'s language.',
  'Do not call any tools and do not take any actions.',
].join(' ')

export class OpenCodeAdapter extends AcpAdapter implements HarnessAdapter {
  readonly capabilities = { mode: true, thinking: false, commandPrefix: '/', backgroundRewind: false } as const
  preview(signal: AbortSignal) { return recentMessages(this.ctx.state.id, signal) }

  async askSide(question: string, signal: AbortSignal) {
    const { id, model } = this.ctx.state
    const api = await openCodeAPI(signal)
    // session.generate exposes session tools without running a tool loop, so disallow tool calls explicitly.
    const prompt = `${SIDE_INSTRUCTIONS}\n\n${question}`
    if (id) return (await api(`session/${encodeURIComponent(id)}/generate`, { prompt })).data.text
    const slash = model?.indexOf('/') ?? -1
    const ref = slash > 0 ? { providerID: model.slice(0, slash), id: model.slice(slash + 1) } : undefined
    return (await api('experimental/generate/text', { prompt, model: ref })).data.text
  }

  async rename(_rpc: Rpc | undefined, title: string) {
    const id = this.ctx.state.id
    if (id) {
      const api = await openCodeAPI(AbortSignal.timeout(10000))
      await api(`session/${encodeURIComponent(id)}`, { title }, 'PATCH')
    }
    this.ctx.state.title = title
  }

  protected override async load(rpc: Rpc, id: string, replay?: Message[]) {
    const [data, revert] = await Promise.all([super.load(rpc, id), id ? revertBoundary(id, new AbortController().signal) : undefined])
    if (!this.ctx.active(rpc)) throw Error('连接已关闭')
    const boundary = this.ctx.state.revertID = revert?.messageID ?? ''
    if (boundary && replay) {
      const at = replay.findIndex(m => m.id === boundary)
      if (at < 0) throw Error('无法定位 OpenCode 已撤回的提问')
      replay.length = at
    }
    return data
  }
  async steer(_rpc: Rpc, { text, images }: Input): Promise<SteerResult> {
    const id = this.ctx.state.id
    try {
      const api = await openCodeAPI(new AbortController().signal)
      const files = images.map(img => ({
        uri: `data:${img.mime};base64,${Buffer.from(img.bytes).toString('base64')}`,
        source: { type: 'inline' }, name: img.name,
      }))
      await api(`session/${encodeURIComponent(id)}/prompt`, {
        text, ...(files.length ? { files } : {}), delivery: 'steer',
      }, 'POST')
      return 'echoed'
    } catch { return 'fallback' }
  }
  private async checkedRevert() {
    const s = this.ctx.state
    const revert = await revertBoundary(s.id, new AbortController().signal)
    if ((revert?.messageID ?? '') !== s.revertID) throw Error('回退位置已变化，请重新打开会话')
    if (revert?.snapshot || revert?.files?.length) throw Error('本次回退包含文件，请在原生 OpenCode 中处理')
    return openCodeAPI(new AbortController().signal)
  }
  async beforeSend() {
    const s = this.ctx.state
    if (!s.revertID) return
    const api = await this.checkedRevert()
    await api(`session/${encodeURIComponent(s.id)}/revert/commit`, undefined, 'POST')
    s.revertID = ''
  }
  async rewind(_rpc: Rpc, index: number) {
    const s = this.ctx.state, api = await this.checkedRevert()
    const messageID = await openCodePrompt(this.ctx, index, api)
    await api(`session/${encodeURIComponent(s.id)}/revert/stage`, { messageID, files: false })
    s.revertID = messageID
    return 'truncate' as const
  }
  async redo() {
    const s = this.ctx.state, api = await this.checkedRevert()
    await api(`session/${encodeURIComponent(s.id)}/revert`, undefined, 'DELETE')
    s.revertID = ''
  }
}
