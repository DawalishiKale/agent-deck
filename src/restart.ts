import { readFile, unlink, writeFile } from 'node:fs/promises'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { directory } from './history'
import { photo } from './images'
import { Session, type ThinkingDisplay, type ToolDisplay } from './session'
import { harnesses, type Harness } from './rpc'

export type Workspace = { tabs: Session[]; active: number; sidebar: boolean }
type SavedTab = {
  harness: Harness; cwd: string; id: string; title: string; draft: string
  showThinking?: boolean
  thinkingDisplay?: ThinkingDisplay
  toolDisplay?: ToolDisplay
  serviceKey?: string
  images: { name: string; data: string }[]
}

// Only pass a nonce through execve. Drafts can be large and private.
const pathFor = (key: string) => join(process.env.XDG_RUNTIME_DIR || tmpdir(), `deck-${process.pid}-${key}.json`)

function serialize(workspace: Workspace) {
  const tabs: SavedTab[] = workspace.tabs.map(({ harness, cwd, state, serviceKey }) => ({
    harness, cwd, serviceKey, id: state.id, title: state.title, draft: state.draft,
    showThinking: state.showThinking, thinkingDisplay: state.thinkingDisplay, toolDisplay: state.toolDisplay,
    images: state.images.map(image => ({ name: image.name, data: Buffer.from(image.bytes).toString('base64') })),
  }))
  return JSON.stringify({ tabs, active: workspace.active, sidebar: workspace.sidebar })
}

function deserialize(text: string): Workspace {
  const saved = JSON.parse(text)
  if (!Array.isArray(saved.tabs) || !Number.isInteger(saved.active) || !saved.tabs[saved.active]) throw Error('无效的工作区快照')
  const tabs = saved.tabs.map((item: SavedTab) => {
    if (!harnesses.includes(item.harness) || typeof item.cwd !== 'string' || typeof item.id !== 'string' ||
        typeof item.title !== 'string' || typeof item.draft !== 'string') throw Error('无效的标签记录')
    const tab = new Session(item.harness, item.cwd)
    tab.serviceKey = item.serviceKey
    tab.state.id = item.id; tab.state.title = item.title; tab.state.draft = item.draft
    tab.state.showThinking = item.showThinking
    tab.state.thinkingDisplay = item.thinkingDisplay ?? (item.showThinking === false ? 'off' : item.showThinking === true ? 'full' : 'summary')
    tab.state.toolDisplay = item.toolDisplay ?? 'compact'
    tab.state.images = item.images.map(image => photo(Buffer.from(image.data, 'base64'), image.name))
    return tab
  })
  return { tabs, active: saved.active, sidebar: saved.sidebar }
}

export async function saveRestart(workspace: Workspace) {
  const key = crypto.randomUUID()
  await writeFile(pathFor(key), serialize(workspace), { flag: 'wx', mode: 0o600 })
  return key
}

export async function restoreRestart(key: string): Promise<Workspace> {
  if (!/^[0-9a-f-]{36}$/.test(key)) throw Error('重启标识无效')
  const file = pathFor(key)
  const workspace = deserialize(await readFile(file, 'utf8'))
  await unlink(file)
  return workspace
}

const lastPath = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'agent-deck', 'last-workspace.json')

// Renderer teardown cannot await I/O. Only publish complete private snapshots.
export function saveLast(workspace: Workspace) {
  if (workspace.tabs.length === 1 && !workspace.tabs.some(({ state }) => state.id || state.phase || state.draft || state.images.length)) return
  const file = lastPath(), temp = `${file}.${crypto.randomUUID()}.tmp`
  // A second, read-only viewer of the same thread must not erase an editor's
  // unsent draft. Restoring its original key still allows an intentional clear.
  if (workspace.tabs.every(t => t.serviceKey && !t.state.draft && !t.state.images.length)) {
    let previous: SavedTab[] = []
    try { previous = JSON.parse(readFileSync(file, 'utf8')).tabs } catch { /* No usable prior workspace. */ }
    if (Array.isArray(previous) && previous.some(old => old?.id && (old.draft || old.images?.length) &&
      workspace.tabs.some(t => t.harness === old.harness && t.state.id === old.id && t.serviceKey !== old.serviceKey))) return
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(temp, serialize(workspace), { flag: 'wx', mode: 0o600 })
    renameSync(temp, file)
  } finally { rmSync(temp, { force: true }) }
}

export async function restoreLast(): Promise<Workspace | undefined> {
  const text = await readFile(lastPath(), 'utf8').catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e
  })
  if (text === undefined) return
  const saved = deserialize(text)
  const tabs = saved.tabs.filter(tab => directory(tab.cwd))
  if (!tabs.length) throw Error('上次工作区的项目目录均已失效')
  return { tabs, active: Math.max(0, tabs.indexOf(saved.tabs[saved.active])), sidebar: saved.sidebar }
}
