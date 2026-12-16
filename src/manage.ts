import { realpathSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { codexAccess } from './adapters/codex'
import { directory, type Entry } from './history'
import { openCodeAPI } from './opencode-api'
import { Rpc } from './rpc'
import type { Session } from './session'

const DECK_ROOT = import.meta.dir.startsWith('/$bunfs/') ? '' : resolve(import.meta.dir, '..')

function canonicalPaths(p: string): string[] {
  const abs = resolve(p)
  try {
    const real = realpathSync(abs)
    return real === abs ? [abs] : [abs, real]
  } catch { return [abs] }
}

export function isProtectedDirectory(cwd: string): boolean {
  const targets = canonicalPaths(cwd)
  const homes = canonicalPaths(homedir())
  for (const target of targets) {
    if (target === '/' || homes.includes(target)) return true
  }
  const protectedSubdirs = [
    'Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Public', 'Templates', 'Videos',
    '.config', '.local', '.cache', '.ssh', '.gnupg', '.gemini', '.codex', '.agents', '.opencode',
  ]
  const protectedSet = new Set<string>()
  for (const home of homes) {
    for (const rel of protectedSubdirs) {
      for (const p of canonicalPaths(join(home, rel))) protectedSet.add(p)
    }
  }
  const extra = process.env.AGENT_DECK_PROTECTED_DIRS
  if (extra) {
    const primaryHome = homes[0]
    for (const raw of extra.split(':')) {
      const entry = raw.trim()
      if (!entry) continue
      const dir = entry === '~' ? primaryHome : entry.startsWith('~/') ? join(primaryHome, entry.slice(2)) : resolve(primaryHome, entry)
      for (const p of canonicalPaths(dir)) protectedSet.add(p)
    }
  }
  for (const target of targets) {
    if (protectedSet.has(target)) return true
  }
  // Never allow trashing agent-deck itself or any ancestor directory containing it.
  if (DECK_ROOT) {
    for (const root of canonicalPaths(DECK_ROOT)) {
      for (const target of targets) {
        if (target === root || root.startsWith(target + '/')) return true
      }
    }
  }
  return false
}

export type GitRepoStatus = { isRepo: boolean; isRoot: boolean; dirtyCount: number; untrackedCount: number }

async function runCmd(cmd: string[], cwd?: string, timeout = 30000) {
  const proc = Bun.spawn(cmd, { cwd, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code, out, err }
}

export async function inspectGitRepo(cwd: string): Promise<GitRepoStatus> {
  if (!directory(cwd)) return { isRepo: false, isRoot: false, dirtyCount: 0, untrackedCount: 0 }
  const top = await runCmd(['git', '-C', cwd, 'rev-parse', '--show-toplevel'], undefined, 5000)
  if (top.code !== 0) return { isRepo: false, isRoot: false, dirtyCount: 0, untrackedCount: 0 }
  const isRoot = resolve(top.out.trim()) === resolve(cwd)
  if (!isRoot) return { isRepo: true, isRoot: false, dirtyCount: 0, untrackedCount: 0 }
  const st = await runCmd(['git', '-C', cwd, 'status', '--porcelain'], undefined, 5000)
  let dirtyCount = 0, untrackedCount = 0
  for (const line of st.out.split('\n')) {
    if (!line.trim()) continue
    if (line.startsWith('??')) untrackedCount++
    else dirtyCount++
  }
  return { isRepo: true, isRoot: true, dirtyCount, untrackedCount }
}

export async function gitCleanProject(cwd: string): Promise<void> {
  const info = await inspectGitRepo(cwd)
  if (!info.isRepo || !info.isRoot) throw Error('当前目录不是独立的 Git 仓库根目录，已取消 Git 清理')
  const head = await runCmd(['git', '-C', cwd, 'rev-parse', '--verify', 'HEAD'], undefined, 5000)
  if (head.code === 0) {
    const res = await runCmd(['git', '-C', cwd, 'restore', '--staged', '--worktree', '.'])
    if (res.code !== 0) throw Error(res.err.trim() || 'git restore 失败')
  }
  const clean = await runCmd(['git', '-C', cwd, 'clean', '-fd'])
  if (clean.code !== 0) throw Error(clean.err.trim() || 'git clean 失败')
}

export async function trashProjectDirectory(cwd: string): Promise<void> {
  if (!directory(cwd)) throw Error('目标目录不存在')
  if (isProtectedDirectory(cwd)) throw Error('受保护目录，禁止移入回收站')
  if (!Bun.which('gio')) throw Error('系统未安装 gio，无法安全移入回收站')
  const res = await runCmd(['gio', 'trash', '--', resolve(cwd)])
  if (res.code !== 0) throw Error(res.err.trim() || '移入回收站失败')
}

export async function deleteProjectSessions(entries: Entry[], del: (entry: Entry) => Promise<void>) {
  let deleted = 0
  const failed: string[] = []
  for (const entry of entries) {
    try { await del(entry); deleted++ }
    catch (e) { failed.push(`${entry.harness}:${entry.id.slice(0, 8)} (${String(e)})`) }
  }
  return { deleted, failed }
}

export async function createProject(cwd: string) {
  await mkdir(cwd, { recursive: true })
  if (!directory(cwd)) throw Error('项目路径不是目录')
}

export async function deleteSession(entry: Entry) {
  const { harness, id, cwd } = entry
  if (harness === 'opencode') {
    if (!/^ses_[\w-]+$/.test(id)) throw Error('无效的 OpenCode 会话 ID')
    const api = await openCodeAPI(new AbortController().signal)
    await api('session/' + encodeURIComponent(id), undefined, 'DELETE')
    return
  }
  // AGY accepts prefixes and bulk filters. Only pass an exact, full UUID.
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) throw Error('需要完整的会话 ID')
  if (harness === 'agy') {
    const clean = async (flag: string) => {
      const proc = Bun.spawn(['agy', 'conversations', 'clean', flag, id], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 30000 })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      if (code) throw Error(err.trim() || 'AGY 删除失败')
      return out + err
    }
    const preview = await clean('--dry-run')
    if (!/Matched 1 conversation\(s\)/.test(preview) || !preview.split('\n').some(s => s.trim().split(/\s+/)[0] === id)) {
      throw Error('AGY 未精确匹配该会话')
    }
    await clean('--yes')
    return
  }
  const rpc = new Rpc('codex', directory(cwd) ? cwd : process.cwd())
  try { await rpc.init(); await rpc.call('thread/delete', { threadId: id }) }
  finally { rpc.close() }
}

// Resolve locally submitted prompts against the native tail, skipping any
// staged (still returned by the API) messages. Never guess by text alone.
export async function openCodePrompt(tab: { state: Pick<Session['state'], 'messages' | 'revertID' | 'id'> }, index: number, api: Awaited<ReturnType<typeof openCodeAPI>>) {
  const { state } = tab
  const tail = state.messages.slice(index).filter(m => m.kind === 'user').reverse()
  let boundary = state.revertID, query = 'order=desc&limit=100&type=user', at = 0
  while (query) {
    const page = await api(`session/${encodeURIComponent(state.id)}/message?${query}`)
    for (const message of page.data) {
      if (boundary) { if (message.id === boundary) boundary = ''; continue }
      const expected = tail[at++]
      if (message.type !== 'user' || (expected.id ? message.id !== expected.id : message.text !== expected.text)) {
        throw Error('提问与原生记录不一致，请重新打开会话')
      }
      if (at === tail.length && message.id?.startsWith('msg_')) return message.id as string
    }
    query = page.cursor?.next ? 'cursor=' + encodeURIComponent(page.cursor.next) : ''
  }
  throw Error('未找到原生提问位置，请重新打开会话')
}

// Branch before the selected prompt. Never rewrite the source session or undo files.
export async function branchBefore(tab: Session, index: number): Promise<Entry> {
  const { cwd, harness, state } = tab, prompt = state.messages[index]
  if (prompt?.kind !== 'user' || !state.id) throw Error('请选择历史提问')
  let id: string
  if (harness === 'opencode') {
    const api = await openCodeAPI(new AbortController().signal)
    const path = `session/${encodeURIComponent(state.id)}`
    const before = prompt.id ?? await openCodePrompt(tab, index, api)
    if (!before?.startsWith('msg_')) throw Error('未找到原生提问位置，请重新打开会话')
    const result = await api(`${path}/fork`, { before })
    id = result.data?.id
  } else if (harness === 'codex' && prompt.previousTurn) {
    const rpc = new Rpc(harness, cwd)
    try {
      await rpc.init()
      const result = await rpc.call('thread/fork', {
        threadId: state.id, lastTurnId: prompt.previousTurn, excludeTurns: true, cwd, ...codexAccess,
      })
      id = result.thread?.id
    } finally { rpc.close() }
  } else throw Error('这条提问没有可用的分支位置')
  if (!id || id === state.id) throw Error('后端没有返回新会话')
  return { id, cwd, harness, title: `分支 · ${state.title}`, updated: Date.now() }
}
