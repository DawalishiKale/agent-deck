import { statSync } from 'node:fs'
import { nativeCommands } from '../commands'
import { oneLine } from '../history'
import { deferredPhoto, deferredPhotoFile, fromBlock, imageBlock, type Photo } from '../images'
import { Rpc, type Payload } from '../rpc'
import type { Message, Setting } from '../session'
import { runSideCLI, sidePrompt } from './side-question'
import { choices, type AdapterContext, type HarnessAdapter, type Input, type SteerResult } from './types'

export const codexAccess = { sandbox: 'danger-full-access', approvalPolicy: 'never' } as const

export class CodexAdapter implements HarnessAdapter {
  readonly capabilities = { mode: false, thinking: 'summary', commandPrefix: '$', backgroundRewind: false } as const
  private models: Payload[] = []
  constructor(private readonly ctx: AdapterContext) {}

  askSide(question: string, signal: AbortSignal) {
    return runSideCLI(this.ctx, ['codex', 'exec', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never'],
      sidePrompt(this.ctx, question), signal)
  }

  async connect(rpc: Rpc, replay?: Message[], preview?: AbortSignal) {
    const { state: s, cwd, active, emit } = this.ctx, resume = s.id
    if (resume && preview) {
      void rpc.call('thread/items/list', {
        threadId: resume, limit: 16, sortDirection: 'desc', ...(rpc.experimentalApi ? { deferImages: true } : {}),
      }).then(page => {
        if (preview.aborted || s.messages.length || !active(rpc)) return
        const rows: Message[] = []
        for (const { item } of page.data.reverse()) {
          if (item.type === 'agentMessage' && item.text) rows.push({ kind: 'assistant', text: item.text })
          if (item.type === 'userMessage') rows.push({ kind: 'user', text: item.content.map((c: Payload) => c.text ?? '[附件]').join('') })
          if (item.type === 'commandExecution') rows.push({ kind: 'tool', text: '$ ' + oneLine(item.command ?? ''), status: item.status })
        }
        s.recent = rows
      }).catch(() => {})
    }
    const data = await rpc.call(resume ? 'thread/resume' : 'thread/start', {
      cwd, ...codexAccess, ...(resume ? { threadId: resume, excludeTurns: true } : {}),
    }, 60000)
    if (!active(rpc)) throw Error('连接已关闭')
    s.id = data.thread.id; s.model = data.model; s.effort = data.reasoningEffort ?? ''
    if (data.sandbox?.type !== 'dangerFullAccess' || data.approvalPolicy !== 'never') {
      emit({ type: 'message', message: { kind: 'error', text: '后端策略限制了完整权限' } })
    }
    let lastTurn: string | undefined
    if (replay) {
      let cursor: string | undefined
      do {
        const page = await rpc.call('thread/items/list', { threadId: s.id, cursor, limit: 100, sortDirection: 'asc' })
        if (!active(rpc)) throw Error('连接已关闭')
        for (const entry of page.data) {
          this.item(entry.item, true, true, entry.turnId !== lastTurn ? lastTurn : undefined, entry.turnId)
          lastTurn = entry.turnId
        }
        cursor = page.nextCursor
      } while (cursor)
    }
    this.panels(rpc)
    return lastTurn
  }
  private panels(rpc: Rpc) {
    const { state, active, emit } = this.ctx
    const fetch = async (name: string, method: string, params: Payload, rows: (r: Payload) => string[]) => {
      try {
        const data = await rpc.call(method, params, 12000)
        if (active(rpc)) state.panels[name] = rows(data)
      } catch { if (active(rpc)) state.panels[name] = ['暂不可用'] }
    }
    const cwds = [this.ctx.cwd]
    void fetch('Skills', 'skills/list', { cwds }, r => {
      const skills = nativeCommands(r.data.flatMap((d: Payload) => d.skills), true)
      emit({ type: 'commands', items: skills })
      return skills.map(c => c.name)
    })
    void fetch('MCP', 'mcpServerStatus/list', { threadId: state.id }, r => r.data.map((d: Payload) => `${d.name} · ${Object.keys(d.tools ?? {}).length} tools`))
    void fetch('Plugins', 'plugin/list', { cwds, marketplaceKinds: ['local'] }, r => r.marketplaces.flatMap((m: Payload) => m.plugins.filter((p: Payload) => p.enabled).map((p: Payload) => p.name)))
  }
  private efforts(model: string) {
    const spec = this.models.find(m => m.id === model || m.model === model)
    this.ctx.state.efforts = (spec?.supportedReasoningEfforts ?? []).map((e: Payload) => ({ id: e.reasoningEffort, name: e.reasoningEffort }))
    return spec?.defaultReasoningEffort ?? ''
  }
  async options(rpc: Rpc, kind: Setting) {
    if (kind === 'mode') return
    if (!this.models.length) this.models = (await rpc.call('model/list', {})).data
    if (!this.ctx.active(rpc)) return
    const s = this.ctx.state
    s.models = choices(this.models)
    const fallback = this.efforts(s.model)
    if (!s.effort) s.effort = fallback
  }
  async select(_rpc: Rpc, kind: Setting, value: string) {
    const s = this.ctx.state
    if (kind === 'model' && value !== s.model) s.effort = this.efforts(value)
  }
  async rename(rpc: Rpc | undefined, title: string) {
    const id = this.ctx.state.id
    if (id) {
      if (rpc && this.ctx.active(rpc)) {
        await rpc.call('thread/name/set', { threadId: id, name: title })
      } else {
        const temp = new Rpc('codex', this.ctx.cwd)
        try {
          await temp.init()
          await temp.call('thread/name/set', { threadId: id, name: title })
        } finally { temp.close() }
      }
    }
    this.ctx.state.title = title
  }
  private input({ text, images }: Input) {
    const skill = text.startsWith('$') && this.ctx.state.commands.find(c => '$' + c.name === text.split(/\s/, 1)[0])
    const input: Payload[] = text ? [{ type: 'text', text, text_elements: [] }] : []
    input.push(...images.map(image => imageBlock(image, true)))
    if (skill && skill.path) input.push({ type: 'skill', name: skill.name, path: skill.path })
    return input
  }
  async send(rpc: Rpc, input: Input) {
    const s = this.ctx.state
    const wantSummary = s.showThinking ?? (s.thinkingDisplay === 'off' ? false : undefined)
    const data = await rpc.call('turn/start', { threadId: s.id, model: s.model, effort: s.effort || undefined,
      summary: wantSummary == null ? undefined : wantSummary ? 'auto' : 'none',
      input: this.input(input), approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } })
    return { turnID: data.turn.id as string }
  }
  async steer(rpc: Rpc, input: Input, turn: string): Promise<SteerResult> {
    if (!turn) return 'fallback'
    try {
      await rpc.call('turn/steer', { threadId: this.ctx.state.id, expectedTurnId: turn, input: this.input(input) })
      return 'injected'
    } catch { return 'fallback' }
  }
  stop(rpc: Rpc, turn: string) {
    if (!turn) return
    void rpc.call('turn/interrupt', { threadId: this.ctx.state.id, turnId: turn }).catch(e => {
      if (this.ctx.active(rpc)) this.ctx.emit({ type: 'message', message: { kind: 'error', text: String(e) } })
    })
  }
  async compact(rpc: Rpc) { await rpc.call('thread/compact/start', { threadId: this.ctx.state.id }) }
  async rewind(rpc: Rpc, index: number, lastTurn?: string) {
    const { messages, id: threadId } = this.ctx.state, beforeTurnId = messages[index].turnID
    if (!beforeTurnId || messages.slice(0, index).some(m => m.turnID === beforeTurnId)) throw Error('仅支持从完整的 Codex 回合开始回退')
    const latest = await rpc.call('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1 })
    if (!lastTurn || latest.data[0]?.id !== lastTurn) throw Error('Codex 历史已变化，请重新打开会话')
    await rpc.call('thread/revert', { threadId, beforeTurnId })
    return 'truncate' as const
  }

  event(method: string, p: Payload) {
    const { state: s, emit } = this.ctx
    switch (method) {
      case 'account/rateLimits/updated': return emit({ type: 'limits', limits: p.rateLimits })
      case 'item/agentMessage/delta': return emit({ type: 'stream', text: p.delta, id: p.itemId })
      case 'item/reasoning/summaryTextDelta': return emit({ type: 'stream', text: p.delta, id: p.itemId, thought: true })
      case 'item/reasoning/summaryPartAdded': if (p.summaryIndex > 0) emit({ type: 'stream', text: '\n\n', id: p.itemId, thought: true }); break
      case 'item/started': case 'item/completed': this.item(p.item, false, method === 'item/completed'); break
      case 'turn/plan/updated': s.todos = p.plan.map((e: Payload) => `${e.status === 'completed' ? '✓' : '○'} ${e.step}`); break
      case 'thread/tokenUsage/updated': {
        const u = p.tokenUsage
        emit({ type: 'usage', text: u.last.totalTokens.toLocaleString() + (u.modelContextWindow ? ` / ${u.modelContextWindow.toLocaleString()}` : ' tokens') })
        break
      }
      case 'thread/name/updated': if (p.threadName) s.title = oneLine(p.threadName); break
      case 'turn/started': emit({ type: 'started', id: p.turn.id }); break
      case 'thread/compacted': emit({ type: 'message', message: { kind: 'info', text: '已压缩上下文' } }); break
      case 'turn/completed': emit({ type: 'finished', id: p.turn.id, error: p.turn.error?.message, interrupted: p.turn.status === 'interrupted' }); break
      case 'error': if (!p.willRetry && p.error?.message) emit({ type: 'message', message: { kind: 'error', text: p.error.message } })
    }
  }
  private item(item: Payload, history: boolean, completed: boolean, previousTurn?: string, turnID?: string) {
    const { emit } = this.ctx
    if (item.type === 'userMessage') {
      if (!history) return
      const images: Photo[] = []
      const historyImages: NonNullable<Message['historyImages']> = []
      const text = item.content.map((c: Payload) => {
        if (c.type === 'image') {
          const data = c.data ?? c.url
          if (typeof data === 'string' && (c.data || data.startsWith('data:image/'))) {
            historyImages.push(deferredPhoto(data)); return ''
          }
          if (c.imageRef) return '[图片]'
          const image = fromBlock(c)
          if (image) { images.push(image); return '' }
        }
        if (c.type === 'localImage' && typeof c.path === 'string') {
          try {
            if (statSync(c.path).isFile()) { historyImages.push(deferredPhotoFile(c.path)); return '' }
          } catch { /* missing local image */ }
        }
        return c.text ?? `[${c.path ?? c.type}]`
      }).join('')
      emit({ type: 'message', message: {
        kind: 'user', text, ...(images.length ? { images } : {}), ...(historyImages.length ? { historyImages } : {}), previousTurn, turnID,
      } })
    } else if (item.type === 'imageGeneration') {
      if (item.result) {
        if (history) emit({ type: 'message', message: { kind: 'assistant', text: '', historyImages: [deferredPhoto(item.result)] } })
        else {
          const image = fromBlock({ data: item.result })
          if (image) emit({ type: 'message', message: { kind: 'assistant', text: '', images: [image] } })
        }
      } else if (typeof item.savedPath === 'string') {
        try {
          if (statSync(item.savedPath).isFile()) emit({ type: 'message', message: { kind: 'assistant', text: '', historyImages: [deferredPhotoFile(item.savedPath)] } })
        } catch { /* missing generated image */ }
      }
    } else if (item.type === 'agentMessage') {
      if (completed) emit({ type: 'text', kind: 'assistant', text: item.text, id: item.id, replace: true })
    } else if (item.type === 'plan') {
      if (completed && item.text) emit({ type: 'message', message: { kind: 'assistant', text: item.text } })
    } else if (item.type === 'reasoning') {
      if (completed && item.summary?.length) emit({ type: 'thought', text: item.summary.join('\n\n'), id: item.id })
    } else if (item.type === 'contextCompaction') {
      if (completed) emit({ type: 'message', message: { kind: 'info', text: '已压缩上下文' } })
    } else if (item.type !== 'hookPrompt' && item.type !== 'enteredReviewMode' && item.type !== 'exitedReviewMode') {
      const files = item.changes ?? []
      let title: string
      let detail = item.aggregatedOutput || files.map((c: Payload) => c.diff).join('\n')
      if (item.command) title = '$ ' + item.command
      else if (item.type === 'webSearch') title = item.query ? 'Search ' + item.query : 'webSearch'
      else if (item.type === 'imageView') title = item.path ? 'View ' + item.path : 'imageView'
      else if (item.type === 'sleep') title = Number.isFinite(item.durationMs) ? `Sleep ${Math.round(item.durationMs / 1000)}s` : 'sleep'
      else if (item.type === 'subAgentActivity') {
        title = `Subagent ${item.kind ?? 'activity'}${item.agentPath ? ' ' + item.agentPath : ''}${item.model ? ` (${item.model})` : ''}`
      } else if (item.type === 'collabAgentToolCall') {
        title = item.tool ? `Agent ${item.tool}` : 'collabAgentToolCall'
        if (!detail && typeof item.prompt === 'string') detail = item.prompt
      } else {
        title = item.tool || item.name || (files.length ? 'Edit  ' + files.map((c: Payload) => c.path).join(', ') : item.type)
        if (!detail && typeof item.output === 'string') detail = item.output
      }
      emit({ type: 'tool', id: item.id, title, status: item.status || (completed ? 'completed' : 'in_progress'), detail })
    }
  }
}
