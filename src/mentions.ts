import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { matchRank, type NativeCommand } from './commands'

export type MentionToken = { start: number; end: number; query: string }
export type MentionKind = 'file' | 'dir' | 'skill'
export type MentionEntry = { value: string; kind: MentionKind; detail: string }

const BOUNDARY_BEFORE = /[\s([{'"`=:;,.，。（【「]/
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '.next', 'target', '__pycache__', '.cache', '.turbo'])
const CACHE_TTL_MS = 15_000
const workspaceCache = new Map<string, { at: number; items: MentionEntry[] }>()

export function clearMentionCache(cwd?: string) {
  if (cwd) workspaceCache.delete(cwd)
  else workspaceCache.clear()
}

export function activeMention(text: string, cursorIndex: number): MentionToken | undefined {
  const end = Math.max(0, Math.min(cursorIndex, text.length))
  let start = end
  while (start > 0 && !/\s/.test(text[start - 1])) start--
  if (start >= end || text[start] !== '@') return
  // Require start of line or punctuation/whitespace right before '@' so emails like a@b.com don't trigger.
  if (start > 0 && !BOUNDARY_BEFORE.test(text[start - 1])) return
  const query = text.slice(start + 1, end)
  if (query.includes('@')) return
  return { start, end, query }
}

export function applyMention(text: string, token: MentionToken, item: MentionEntry) {
  const inserted = `@${item.value}${item.kind === 'dir' ? '' : ' '}`
  const nextText = text.slice(0, token.start) + inserted + text.slice(token.end)
  return {
    text: nextText,
    cursorIndex: token.start + inserted.length,
    keepOpen: item.kind === 'dir',
  }
}

function buildEntries(files: string[]): MentionEntry[] {
  const seenFiles = new Set<string>()
  const seenDirs = new Set<string>()
  for (const raw of files) {
    const clean = raw.trim().replace(/^\.\//, '')
    if (!clean || seenFiles.has(clean)) continue
    seenFiles.add(clean)
    const parts = clean.split('/')
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc += parts[i] + '/'
      seenDirs.add(acc)
    }
    if (seenFiles.size >= 4000) break
  }
  const dirs: MentionEntry[] = [...seenDirs].sort((a, b) => a.localeCompare(b))
    .map(value => ({ value, kind: 'dir', detail: '[dir]' }))
  const fileItems: MentionEntry[] = [...seenFiles].sort((a, b) => a.localeCompare(b))
    .map(value => ({ value, kind: 'file', detail: '[file]' }))
  return [...dirs, ...fileItems]
}

async function gitFiles(cwd: string, signal?: AbortSignal): Promise<string[] | undefined> {
  try {
    const effective = signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000)
    const proc = Bun.spawn(['git', '-C', cwd, 'ls-files', '--cached', '--others', '--exclude-standard'], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', signal: effective,
    })
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
    if (code !== 0) return
    return out.split('\n').filter(Boolean)
  } catch { return }
}

async function walkFiles(cwd: string, signal?: AbortSignal): Promise<MentionEntry[]> {
  const dirs: MentionEntry[] = []
  const files: MentionEntry[] = []
  const queue: { rel: string; depth: number }[] = [{ rel: '', depth: 0 }]
  while (queue.length && files.length + dirs.length < 1500) {
    if (signal?.aborted) break
    const { rel, depth } = queue.shift()!
    let entries
    try { entries = await readdir(rel ? join(cwd, rel) : cwd, { withFileTypes: true }) }
    catch { continue }
    for (const entry of entries) {
      if (files.length + dirs.length >= 1500) break
      if (entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.agents') continue
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        const next = rel ? `${rel}/${entry.name}` : entry.name
        dirs.push({ value: next + '/', kind: 'dir', detail: '[dir]' })
        if (depth < 4) queue.push({ rel: next, depth: depth + 1 })
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const next = rel ? `${rel}/${entry.name}` : entry.name
        files.push({ value: next, kind: 'file', detail: '[file]' })
      }
    }
  }
  dirs.sort((a, b) => a.value.localeCompare(b.value))
  files.sort((a, b) => a.value.localeCompare(b.value))
  return [...dirs, ...files]
}

export async function listWorkspaceEntries(cwd: string, signal?: AbortSignal): Promise<MentionEntry[]> {
  const hit = workspaceCache.get(cwd)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.items
  const fromGit = await gitFiles(cwd, signal)
  if (signal?.aborted) return hit?.items ?? []
  const items = fromGit ? buildEntries(fromGit) : await walkFiles(cwd, signal)
  if (!signal?.aborted) workspaceCache.set(cwd, { at: Date.now(), items })
  return items
}

export function rankMentions(query: string, workspace: MentionEntry[], skills: NativeCommand[], limit = 40): MentionEntry[] {
  const q = query.trim().toLowerCase()
  const skillItems: MentionEntry[] = skills.map(c => ({
    value: c.name,
    kind: 'skill',
    detail: c.description ? `[skill] ${c.description}` : '[skill]',
  }))
  const combined = [...workspace, ...skillItems]
  if (!q) {
    // Show top-level directories/files first, then skills.
    const topDirs = workspace.filter(w => w.kind === 'dir' && w.value.split('/').length === 2).slice(0, 12)
    const topFiles = workspace.filter(w => w.kind === 'file' && !w.value.includes('/')).slice(0, 16)
    const rest = workspace.filter(w => !topDirs.includes(w) && !topFiles.includes(w)).slice(0, 12)
    return [...topDirs, ...topFiles, ...skillItems.slice(0, 10), ...rest].slice(0, limit)
  }
  const hasSlash = q.includes('/')
  const scored: { item: MentionEntry; rank: number }[] = []
  for (const item of combined) {
    const base = item.kind === 'dir' ? basename(item.value.slice(0, -1)) : basename(item.value)
    const pathRank = matchRank(item.value, q, item.kind === 'skill' ? item.detail : '')
    const baseRank = !hasSlash ? matchRank(base, q, '') : Infinity
    const rank = Math.min(pathRank, baseRank < Infinity ? baseRank - 0.5 : Infinity)
    if (Number.isFinite(rank)) scored.push({ item, rank })
  }
  scored.sort((a, b) => a.rank - b.rank || a.item.value.length - b.item.value.length || a.item.value.localeCompare(b.item.value))
  return scored.slice(0, limit).map(s => s.item)
}
