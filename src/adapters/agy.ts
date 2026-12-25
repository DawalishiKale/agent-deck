import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { agyRewind } from '../agy-rewind'
import { agyPreview, oneLine, readTitleOverrideSync, saveAgyPreview, saveTitleOverride } from '../history'
import { deferredPhotoFile } from '../images'
import { deleteSession } from '../manage'
import type { Payload, Rpc } from '../rpc'
import type { Message } from '../session'
import { AcpAdapter } from './acp'
import { runSideCLI, sidePrompt } from './side-question'
import type { HarnessAdapter, ReloadAfterCommit } from './types'

export function agyTranscriptPath(id: string) {
  const root = process.env.AGY_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity-cli')
  return join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
}

export { deferredPhotoFile }

export function agyTrailingError(id: string): string | undefined {
  if (!id) return
  let raw = ''
  try { raw = readFileSync(agyTranscriptPath(id), 'utf8') } catch { return }
  const lines = raw.trimEnd().split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let entry: Payload
    try { entry = JSON.parse(line) } catch { return }
    if (entry.type === 'ERROR_MESSAGE') {
      const msg = typeof entry.error === 'string' ? entry.error : typeof entry.content === 'string' ? entry.content : ''
      return msg.trim() || '后端请求失败'
    }
    return
  }
}

export function hydrateAgyImages(id: string, messages: Message[]) {
  if (!id || !messages.length) return
  const transcript = agyTranscriptPath(id)
  let raw = ''
  try { raw = readFileSync(transcript, 'utf8') } catch { return }
  const uploadsRoot = join(dirname(dirname(dirname(transcript))), '.user_uploaded') + '/'
  const turns: { text: string; files: string[] }[] = []
  for (const line of raw.split('\n')) {
    if (!line || !line.includes('"USER_INPUT"')) continue
    let entry: Payload
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.type !== 'USER_INPUT' || typeof entry.content !== 'string') continue
    const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(entry.content)
    const text = (req ? req[1] : entry.content).trim()
    const files: string[] = []
    const imgBlock = /The user has uploaded \d+ image\(s\):\n((?:- [^\n]+\n?)+)/.exec(entry.content)
    if (imgBlock) {
      for (const m of imgBlock[1].matchAll(/^- ([^\n]+)$/gm)) {
        const file = m[1].trim()
        if (file.startsWith(uploadsRoot)) {
          try { if (statSync(file).isFile()) files.push(file) } catch { /* missing upload */ }
        }
      }
    }
    turns.push({ text, files })
  }
  if (!turns.some(t => t.files.length)) return
  let cursor = 0
  for (const m of messages) {
    if (m.kind !== 'user') continue
    const wanted = m.text.trim()
    let matched = -1
    for (let i = cursor; i < turns.length; i++) {
      if (turns[i].text === wanted) { matched = i; break }
    }
    if (matched < 0) continue
    cursor = matched + 1
    const files = turns[matched].files
    if (files.length && !m.images?.length && !m.historyImages?.length) m.historyImages = files.map(deferredPhotoFile)
  }
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export function agySideSessionId(out: string, mainId: string): string | undefined {
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    let row: Payload
    try { row = JSON.parse(line) } catch { continue }
    for (const source of [row, row.result, row.init, row.data]) {
      if (!source || typeof source !== 'object') continue
      for (const key of ['session_id', 'conversation_id', 'sessionId', 'conversationId']) {
        const value = source[key]
        if (typeof value === 'string' && UUID.test(value) && value !== mainId) return value
      }
    }
  }
}

export class AgyAdapter extends AcpAdapter implements HarnessAdapter {
  readonly capabilities = { mode: true, thinking: 'full', commandPrefix: '/', backgroundRewind: true } as const
  // Consecutive interrupted turns can replay as separate, ID-less user texts.
  protected override separatePrompts = true
  transcriptPath = agyTranscriptPath
  activeTranscriptHint(id: string) {
    const err = agyTrailingError(id)
    if (!err) return
    const brief = oneLine(err)
    if (/idle timeout|deadline exceeded|EOF|attempt\s+\d+|retry/i.test(brief)) {
      return `上游重试中 · ${brief.slice(0, 48)}`
    }
    return `上游异常 · ${brief.slice(0, 48)}`
  }
  preview() { return agyPreview(this.ctx.state.id, this.ctx.cwd) }
  async askSide(question: string, signal: AbortSignal) {
    const input = { event: 'user', message: { content: sidePrompt(this.ctx, question) } }
    let out = ''
    try {
      out = await runSideCLI(this.ctx, ['agy', '-p', '--mode', 'plan', '--disable-slash-commands',
        '--input-format', 'stream-json', '--output-format', 'stream-json'], JSON.stringify(input) + '\n', signal)
    } catch (error) {
      if (error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string') out = error.stdout
      throw error
    } finally {
      const tempId = agySideSessionId(out, this.ctx.state.id)
      if (tempId) {
        void deleteSession({ id: tempId, harness: 'agy', cwd: this.ctx.cwd, title: '', updated: 0 }).catch(() => {})
      }
    }
    for (const line of out.split('\n').reverse()) {
      if (!line.trim()) continue
      let row: Payload
      try { row = JSON.parse(line) } catch { continue }
      if (row.event !== 'result') continue
      if (row.result?.status !== 'SUCCESS') throw Error(row.result?.error || 'AGY 临时提问失败')
      return row.result.response ?? ''
    }
    throw Error('AGY 未返回临时回答')
  }
  async rename(_rpc: Rpc | undefined, title: string) {
    if (this.ctx.state.id) await saveTitleOverride('agy', this.ctx.state.id, title)
    this.ctx.state.title = title
  }
  async connect(rpc: Rpc, replay?: Message[]) {
    await super.connect(rpc, replay)
    const { state, cwd } = this.ctx
    if (state.id) {
      const override = readTitleOverrideSync('agy', state.id)
      if (override) state.title = override
    }
    if (replay && state.id && this.ctx.active(rpc)) {
      hydrateAgyImages(state.id, replay)
      const trailing = agyTrailingError(state.id)
      if (trailing && replay.at(-1)?.kind !== 'error') replay.push({ kind: 'error', text: trailing })
      void saveAgyPreview(state.id, cwd, replay).catch(() => {})
    }
    return undefined
  }
  afterPrompt() {
    const { state, cwd } = this.ctx
    if (!state.id) return
    void saveAgyPreview(state.id, cwd, state.messages).catch(() => {})
    return agyTrailingError(state.id)
  }
  // A concurrent prompt takes over without cancelling the running tools.
  steer() { return 'handoff' as const }
  async rewind(_rpc: Rpc, index: number, _lastTurn: string | undefined, reload: ReloadAfterCommit) {
    const { state, cwd } = this.ctx
    const prompts = state.messages.filter(m => m.kind === 'user')
    const at = prompts.indexOf(state.messages[index])
    const tail = prompts.slice(at).reverse().map(m => m.text)
    // Warm the replacement service without loading the conversation until the TUI commits.
    await reload(next => next.call('session/list', {}), (signal, commit) => agyRewind(cwd, state.id, tail, signal, commit))
    const kept = state.messages.filter(m => m.kind === 'user')
    if (kept.length !== at || kept.some((m, i) => m.text !== prompts[i].text)) throw Error('AGY 回退结果不符，已重新读取原生记录')
    return 'reloaded' as const
  }
}
