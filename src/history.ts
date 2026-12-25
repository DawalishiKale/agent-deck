import { homedir } from 'node:os'
import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { Rpc, type Harness, type Payload } from './rpc'
import { openCodeAPI } from './opencode-api'
import type { Message } from './session'
import type { DeckClient } from './service-client'

export type Entry = { id: string; harness: Harness; cwd: string; title: string; updated: number }
export const short = (path: string) => path === homedir() ? '~' : path.startsWith(homedir() + '/') ? '~' + path.slice(homedir().length) : path
export const expand = (cwd: string, path: string) => resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()))
export const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').trim()
export const identity = (row: Entry) => row.harness + ':' + row.id
export function directory(cwd: string) {
  try { return statSync(cwd, { throwIfNoEntry: false })?.isDirectory() === true }
  catch { return false }
}

export type FolderCandidate = { name: string; cwd: string; fill: string }

export function folderCompletions(baseCwd: string, rawInput: string): FolderCandidate[] {
  const input = rawInput.trim()
  let scanDir: string
  let displayPrefix: string
  let needle: string

  if (!input) {
    scanDir = baseCwd
    displayPrefix = './'
    needle = ''
  } else if (input === '~') {
    scanDir = homedir()
    displayPrefix = '~/'
    needle = ''
  } else if (input === '..') {
    scanDir = expand(baseCwd, '..')
    displayPrefix = '../'
    needle = ''
  } else if (input.endsWith('/')) {
    scanDir = expand(baseCwd, input)
    displayPrefix = input
    needle = ''
  } else {
    const slash = input.lastIndexOf('/')
    if (slash >= 0) {
      displayPrefix = input.slice(0, slash + 1)
      needle = input.slice(slash + 1)
      scanDir = expand(baseCwd, displayPrefix)
    } else {
      displayPrefix = ''
      needle = input
      scanDir = baseCwd
    }
  }

  let entries: Dirent[]
  try { entries = readdirSync(scanDir, { withFileTypes: true }) } catch { return [] }

  const showHidden = needle.startsWith('.')
  const lowerNeedle = needle.toLowerCase()
  const prefixHits: FolderCandidate[] = []
  const subHits: FolderCandidate[] = []

  for (const entry of entries) {
    const name = entry.name
    if (!showHidden && name.startsWith('.')) continue
    const full = join(scanDir, name)
    if (!entry.isDirectory() && !(entry.isSymbolicLink() && directory(full))) continue
    const lower = name.toLowerCase()
    if (lowerNeedle && !lower.includes(lowerNeedle)) continue
    const item: FolderCandidate = { name, cwd: full, fill: `${displayPrefix}${name}/` }
    if (!lowerNeedle || lower.startsWith(lowerNeedle)) prefixHits.push(item)
    else subHits.push(item)
  }

  const cmp = (a: FolderCandidate, b: FolderCandidate) => a.name.localeCompare(b.name)
  prefixHits.sort(cmp)
  subHits.sort(cmp)
  return [...prefixHits, ...subHits].slice(0, 60)
}

export function completeFolderInput(rawInput: string, candidates: FolderCandidate[], selectedFill?: string): string | undefined {
  if (selectedFill) return selectedFill
  if (!candidates.length) return undefined
  if (candidates.length === 1) return candidates[0].fill
  const current = rawInput.trim()
  let prefix = candidates[0].fill
  for (let i = 1; i < candidates.length && prefix; i++) {
    const target = candidates[i].fill
    let j = 0
    while (j < prefix.length && j < target.length && prefix[j].toLowerCase() === target[j].toLowerCase()) j++
    prefix = prefix.slice(0, j)
  }
  if (prefix.length > current.length) return prefix
  return candidates[0].fill
}

// AGY sometimes returns URI-escaped path segments in an otherwise normal cwd.
// Prefer a real literal path; never decode separators or introduce traversal.
function workingDirectory(harness: Harness, cwd: string) {
  if (harness !== 'agy' || !cwd.includes('%') || directory(cwd)) return resolve(cwd)
  try {
    const parts = cwd.split('/').map(part => decodeURIComponent(part))
    if (!parts.some(part => part === '.' || part === '..' || /[\/\x00-\x1f\x7f]/.test(part))) return resolve(parts.join('/'))
  } catch { /* A literal percent is legal in a local directory name. */ }
  return resolve(cwd)
}

const cacheDir = () => join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'agent-deck')
const hiddenFile = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'agent-deck', 'hidden-projects.json')

async function save(file: string, data: unknown) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(data), { mode: 0o600 })
  await rename(temp, file)
}

export async function hiddenProjects(): Promise<Set<string>> {
  const keys = JSON.parse(await readFile(hiddenFile(), 'utf8').catch(() => '[]'))
  return new Set(Array.isArray(keys) ? keys.filter(k => typeof k === 'string') : [])
}
export const saveHidden = (keys: Set<string>) => save(hiddenFile(), [...keys])

export type Library = { projects: string[]; removed: string[] }
export const emptyLibrary = (): Library => ({ projects: [], removed: [] })
const libraryFile = () => join(dirname(hiddenFile()), 'library.json')
export async function readLibrary(): Promise<Library> {
  const data = JSON.parse(await readFile(libraryFile(), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '{}'
    throw error
  }))
  return { projects: data.projects ?? [], removed: data.removed ?? [] }
}
export const saveLibrary = (data: Library) => save(libraryFile(), data)

const titlesFile = () => join(dirname(hiddenFile()), 'session-titles.json')
export async function readTitleOverrides(): Promise<Record<string, string>> {
  const data = JSON.parse(await readFile(titlesFile(), 'utf8').catch(() => '{}'))
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(data)) if (typeof v === 'string' && v.trim()) out[k] = v
  return out
}
export function readTitleOverrideSync(harness: Harness, id: string): string | undefined {
  if (!id) return
  try {
    const data = JSON.parse(readFileSync(titlesFile(), 'utf8'))
    const value = data?.[`${harness}:${id}`]
    return typeof value === 'string' && value.trim() ? value : undefined
  } catch { return }
}
export async function saveTitleOverride(harness: Harness, id: string, title: string) {
  if (!id) return
  const clean = oneLine(title).slice(0, 180)
  if (!clean) return
  const current = await readTitleOverrides()
  current[`${harness}:${id}`] = clean
  await save(titlesFile(), current)
}

const previewPath = (id: string) => join(cacheDir(), 'agy', encodeURIComponent(id) + '.json')
export async function agyPreview(id: string, cwd: string): Promise<Message[]> {
  const saved = JSON.parse(await readFile(previewPath(id), 'utf8'))
  if (saved.cwd !== cwd || !Array.isArray(saved.rows)) return []
  return saved.rows.filter((r: Message) => (r.kind === 'user' || r.kind === 'assistant') && typeof r.text === 'string')
}
export function saveAgyPreview(id: string, cwd: string, messages: Message[]) {
  const rows = messages.slice(-40).filter(m => (m.kind === 'user' || m.kind === 'assistant') && m.text)
    .slice(-4).map(({ kind, text }) => ({ kind, text: text.slice(-4000) }))
  return save(previewPath(id), { cwd, rows })
}

export function matches(query: string, ...parts: string[]) {
  const text = parts.join(' ').toLowerCase()
  return query.trim().toLowerCase().split(/\s+/).every(word => text.includes(word))
}

export function projectRows(entries: Entry[], query: string, project = '') {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  return entries.filter(s => {
    if (project && s.cwd !== project) return false
    if (!words.length) return true
    const text = `${s.title} ${s.cwd} ${short(s.cwd)} ${s.harness}`.toLowerCase()
    return words.every(w => text.includes(w))
  }).sort((a, b) => b.updated - a.updated)
}

export function projects(entries: Entry[], open: string[]) {
  const paths = new Map<string, number>(open.map(path => [path, 0]))
  for (const e of entries) paths.set(e.cwd, (paths.get(e.cwd) ?? 0) + 1)
  return [...paths].map(([cwd, count]) => ({ cwd, name: basename(cwd) || '/', count }))
}

export function parseEntry(harness: Harness, row: Payload): Entry | undefined {
  if (row.parentID || row.parentSessionId || row.parentThreadId || row.source?.subAgent) return
  const id = harness === 'codex' ? row.id : row.sessionId ?? row.id
  const cwd = row.location?.directory ?? row.cwd
  if (!id || !cwd || !isAbsolute(cwd)) return
  if (harness === 'opencode' && (row.time?.archived || id.startsWith('ses_mc_bg_'))) return
  const time = row.updatedAt ?? row.createdAt
  return { harness, id, cwd: workingDirectory(harness, cwd), title: oneLine(row.name || row.title || row.preview || '未命名').slice(0, 180),
    updated: row.time?.updated ?? (typeof time === 'number' ? time * 1000 : Date.parse(time) || 0) }
}

// One cache per native store. A lookup never starts an unrelated CLI.
export class Catalog {
  private client?: Rpc
  private expiry?: ReturnType<typeof setTimeout>
  private controller?: AbortController
  private running?: Promise<void>
  private lastSync = 0
  private restored = false
  entries: Entry[] = []
  error = ''
  get loading() { return !!this.running }
  constructor(readonly harness: Harness, private changed: () => void, private service?: DeckClient) {}

  refresh(cwd: string) {
    if (this.running) return this.running
    if (Date.now() - this.lastSync < 10000 && (this.client || this.service || this.harness === 'opencode')) return Promise.resolve()
    this.error = ''
    this.running = this.sync(cwd).catch(e => { this.error = `${this.harness}: ${e}`; this.close() }).finally(() => {
      if (this.client) this.expiry = setTimeout(() => this.close(), 90000)
      this.running = undefined; this.changed()
    })
    this.changed()
    return this.running
  }

  // The external CLI handshake is slow. Serve last-known metadata while it runs.
  private async sync(cwd: string) {
    const controller = this.controller = new AbortController()
    const file = join(cacheDir(), `${this.harness}-history-v1.json`)
    const cache = this.harness !== 'opencode'
    if (cache && !this.restored) {
      this.restored = true
      try {
        const rows = JSON.parse(await readFile(file, 'utf8'))
        if (controller.signal.aborted) return
        if (Array.isArray(rows) && rows.every(r => r?.harness === this.harness && typeof r.id === 'string' &&
          typeof r.title === 'string' && typeof r.cwd === 'string' && isAbsolute(r.cwd) && Number.isFinite(r.updated))) {
          this.entries = rows
          this.changed()
        }
      } catch { /* First use or invalid cache: fall through to the native store. */ }
    }
    if (controller.signal.aborted) return
    if (this.service) {
      const rows = await this.service.call('list', { cwd, harness: this.harness })
      if (!controller.signal.aborted) { this.entries = await this.applyOverrides(rows); this.lastSync = Date.now() }
      return
    }
    await this.list(cwd, controller.signal)
    if (cache) await save(file, this.entries).catch(() => {})
  }

  private async applyOverrides(rows: Entry[]) {
    if (this.harness !== 'agy' || !rows.length) return rows
    const overrides = await readTitleOverrides().catch(() => ({} as Record<string, string>))
    return rows.map(r => {
      const custom = overrides[`${r.harness}:${r.id}`]
      return custom ? { ...r, title: custom } : r
    })
  }

  private async pages(cwd: string, signal: AbortSignal) {
    // ACP session/list omits parentID. Only the native API can distinguish
    // delegated runs from main conversations with similar titles.
    if (this.harness === 'opencode') {
      const api = await openCodeAPI(signal)
      return async (cursor?: string) => {
        const query = cursor ? 'cursor=' + encodeURIComponent(cursor) : 'parentID=null&archived=false&limit=100'
        const page = await api('session?' + query)
        return { items: page.data, next: page.cursor?.next }
      }
    }
    clearTimeout(this.expiry)
    const rpc = this.client ??= new Rpc(this.harness, cwd)
    rpc.onExit = () => { if (this.client === rpc) this.client = undefined }
    const codex = this.harness === 'codex'
    await rpc.init()
    return async (cursor?: string) => {
      const result = codex ? await rpc.call('thread/list', { cursor, limit: 100, sortKey: 'updated_at',
        sourceKinds: ['cli', 'vscode', 'appServer', 'exec', 'unknown'] }) : await rpc.call('session/list', { cursor })
      return { items: codex ? result.data : result.sessions, next: result.nextCursor }
    }
  }

  private async list(cwd: string, signal: AbortSignal) {
    const page = await this.pages(cwd, signal)
    const rows = new Map<string, Entry>()
    let cursor: string | undefined
    const seen = new Set<string>()
    do {
      const { items, next } = await page(cursor)
      for (const item of items ?? []) {
        const row = parseEntry(this.harness, item)
        if (row && !rows.has(row.id)) rows.set(row.id, row)
      }
      cursor = next
      if (cursor && seen.has(cursor)) break
      if (cursor) seen.add(cursor)
    } while (cursor)
    this.entries = await this.applyOverrides([...rows.values()])
    this.lastSync = Date.now()
  }

  renameEntry(id: string, title: string) {
    if (!id || !title) return
    const clean = oneLine(title).slice(0, 180)
    let updated = false
    this.entries = this.entries.map(e => {
      if (e.id !== id) return e
      updated = true
      return { ...e, title: clean }
    })
    if (updated) this.changed()
  }

  // Transfer ownership once: list and load share a handshake, never two live tabs.
  take(cwd: string) {
    const rpc = this.client
    if (!rpc || (rpc.cwd !== cwd && this.harness !== 'agy')) return
    clearTimeout(this.expiry); this.client = undefined
    return rpc
  }
  async forget(id: string) {
    await this.running
    this.entries = this.entries.filter(e => e.id !== id)
    this.close(); this.invalidate(); this.changed()
    if (this.service) return
    if (this.harness === 'agy') await unlink(previewPath(id)).catch(() => {})
    if (this.harness !== 'opencode') await save(join(cacheDir(), `${this.harness}-history-v1.json`), this.entries)
  }
  close() { clearTimeout(this.expiry); this.controller?.abort(); this.client?.close(); this.client = undefined }
  invalidate() { this.lastSync = 0 }
}
