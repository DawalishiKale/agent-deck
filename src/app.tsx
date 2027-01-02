import { For, Show, batch, createEffect, createMemo, createSignal, onCleanup } from 'solid-js'
import { useKeyboard, usePaste, useRenderer, useTerminalDimensions } from '@opentui/solid'
import { decodePasteBytes, type ScrollBoxRenderable, type TextareaRenderable } from '@opentui/core'
import { hostname } from 'node:os'
import { basename } from 'node:path'
import { Catalog, completeFolderInput, directory, expand, folderCompletions, hiddenProjects, identity, matches, oneLine, projectRows, projects, saveHidden, short, type Entry } from './history'
import { emptyLibrary, readLibrary, saveLibrary, type Library } from './history'
import { branchBefore, createProject, deleteProjectSessions, deleteSession, gitCleanProject, inspectGitRepo, isProtectedDirectory, trashProjectDirectory } from './manage'
import { harnesses, labels, type Harness } from './rpc'
import { Session, messagePhotos, type Choice, type Setting } from './session'
import { Conversation, Sidebar, ProjectFooter, formatDuration, accent, bg, panel, soft, fg, dim, gold, mint, red, type Suggestion } from './view'
import { OpenCodeSidebar } from './opencode-sidebar'
import { Palette, type Row, type Action } from './palette'
import { aliases, matchRank } from './commands'
import { inspectMcp, type McpReport } from './mcp'
import { activeMention, applyMention, listWorkspaceEntries, rankMentions, type MentionEntry } from './mentions'
import { localTime } from './quota'
import { monitorQuotas } from './quota-monitor'
import { saveLast, saveRestart, type Workspace } from './restart'
import { isCompiled, RemoteSession, type DeckClient } from './service-client'
import { imagePaths, photo, readClipboard, readPhoto, type Photo } from './images'
import pkg from '../package.json'

const titles = {
  commands: '搜索命令', harness: '选择 Harness', session: '搜索会话', project: '搜索项目或输入路径', tabs: '切换标签页',
  model: '选择模型', mode: '选择 Agent / 模式', effort: '选择思考强度', plugins: '后端命令与扩展', mcp: 'MCP 服务器状态',
  rename: '重命名当前会话',
  shortcuts: '搜索快捷键', find: '查找会话内容', timeline: '会话时间线', status: '会话状态',
  source: '选择要搜索的 Harness', prompts: '搜索历史提问', folder: '项目名称或路径（相对当前目录）',
  usage: '账户剩余额度', credits: 'AGY · G1 积分',
  undo: '回退到哪条提问之前？',
}
type Menu = keyof typeof titles
const sources = [...harnesses, 'all'] as const
type Source = typeof sources[number]

export function truncateDisplayWidth(text: string, maxCols: number): string {
  if (maxCols <= 0) return ''
  if (Bun.stringWidth(text) <= maxCols) return text
  if (maxCols === 1) return '…'
  const limit = maxCols - 1
  let out = '', width = 0
  for (const ch of text) {
    const w = Bun.stringWidth(ch)
    if (width + w > limit) break
    out += ch
    width += w
  }
  return out.trimEnd() + '…'
}

export function formatGenerationStatus(opts: {
  spinner: string; label: string; elapsed: string; stop: string; maxWidth: number
}): string {
  const { spinner, label, elapsed, stop, maxWidth } = opts
  const candidates = [
    `${spinner} ${[label, elapsed, stop].filter(Boolean).join(' · ')}`,
    `${spinner} ${[label, elapsed].filter(Boolean).join(' · ')}`,
    `${spinner} ${label}`,
  ]
  for (const text of candidates) {
    if (Bun.stringWidth(text) <= maxWidth) return text
  }
  return truncateDisplayWidth(candidates.at(-1)!, maxWidth)
}
const sourceLabel = (source: Source) => source === 'all' ? '全部 Harness' : labels[source]

export function App(props: { cwd: string; harness: Harness; workspace?: Workspace; onExit?: (workspace: Workspace) => void; service?: DeckClient }) {
  const renderer = useRenderer(), size = useTerminalDimensions()
  const launchDir = process.cwd()
  const service = props.service
  const newTab = (h: Harness, cwd: string, entry?: Entry) => service ? new RemoteSession(service, h, cwd, entry) : new Session(h, cwd, entry)
  const [tabs, setTabs] = createSignal(props.workspace?.tabs ?? [newTab(props.harness, props.cwd)])
  const [current, setCurrent] = createSignal(tabs()[props.workspace?.active ?? 0])
  const workspace = (): Workspace => ({ tabs: tabs(), active: tabs().indexOf(current()), sidebar: sidebar() })
  let restarting = false
  const pendingRestore = new Set(tabs().filter(t => t.state.id))
  const [menu, setMenu] = createSignal<Menu>()
  const [preview, setPreview] = createSignal<Photo>()
  const [index, setIndex] = createSignal(0), [query, setQuery] = createSignal('')
  const [scope, setScope] = createSignal(''), [sidebar, setSidebar] = createSignal(props.workspace?.sidebar ?? true)
  const wideSidebar = () => sidebar() && size().width >= 104
  const quotas = monitorQuotas(tabs, current, wideSidebar, service)
  const quota = () => menu() === 'credits' ? quotas.credits : quotas.source(current())
  const refreshQuota = () => void quota().refresh(current().cwd, 'manual', current().state.id)
  const sidebarWidth = () => Math.min(42, size().width - 72)
  function usage(type: 'usage' | 'credits' = 'usage') {
    show(type)
    refreshQuota()
  }
  const [notice, setNotice] = createSignal(''), [choices, setChoices] = createSignal<Choice[]>([])
  const [revision, update] = createSignal(0)
  const catalogs = harnesses.map(h => new Catalog(h, () => update(v => v + 1), service))
  const catalogFor = (h: Harness) => catalogs.find(c => c.harness === h)!
  createEffect(() => {
    const tab = current(), catalog = catalogFor(tab.harness)
    const take = () => catalog.take(tab.cwd)
    // A targeted -c may already own the client used for its history lookup.
    tab.acquire ??= take
    if (!service && pendingRestore.delete(tab)) {
      void tab.resume()
      tab.acquire = take
    }
    if (tab.harness !== 'agy' || tab.state.id || tab.state.phase) return
    const timer = setTimeout(() => void catalog.refresh(tab.cwd), 200)
    onCleanup(() => clearTimeout(timer))
  })
  const [source, setSource] = createSignal<Source>(props.harness)
  const [showAll, setShowAll] = createSignal(false)
  const [hidden, setHidden] = createSignal(new Set<string>())
  const [library, setLibrary] = createSignal(emptyLibrary())
  const [fullText, setFullText] = createSignal(false)
  type ConfirmChoice = { label: string; hint?: string; danger?: boolean; run: () => Promise<void> }
  type ConfirmState = { title: string; detail: string; run?: () => Promise<void>; choices?: ConfirmChoice[]; index?: number }
  const [confirm, setConfirm] = createSignal<ConfirmState>()
  const [busy, setBusy] = createSignal(false)
  let saving = false
  const included = (h: Harness) => source() === 'all' || source() === h
  const activeCatalogs = createMemo(() => catalogs.filter(c => included(c.harness)))
  let previousSearch: { type: 'session' | 'project'; query: string; index: number }
  const [newProject, setNewProject] = createSignal('')
  const [leader, setLeader] = createSignal(false)
  const [slashIndex, setSlashIndex] = createSignal(0), [slashHidden, setSlashHidden] = createSignal(false)
  const [cursorIndex, setCursorIndex] = createSignal(0)
  const [workspaceFiles, setWorkspaceFiles] = createSignal<MentionEntry[]>([])
  const [workspaceLoading, setWorkspaceLoading] = createSignal(false)
  const [mcpReport, setMcpReport] = createSignal<McpReport>({ items: [] })
  const [mcpLoading, setMcpLoading] = createSignal(false)
  let mcpController: AbortController | undefined
  const closed: Session[] = []
  const recent = new Map<Harness, string[]>()
  let leaderTimer: ReturnType<typeof setTimeout>
  let reveal: (index: number | 'back' | 'bottom') => void
  const promptHistory = new WeakMap<Session, { at: number; draft: string }>()
  const restoredDraft = new WeakMap<Session, { text: string; images: Photo[] }>()
  const rewindNotices = new WeakMap<Session, string>()
  let lastEscape: { tab: Session; time: number } | undefined
  let lastStopEscape: { tab: Session; time: number } | undefined
  let lastExit: number | undefined
  let scopedProject = props.cwd
  let editor: TextareaRenderable, scroll: ScrollBoxRenderable
  function refocusEditor() {
    if (!menu() && !preview() && !confirm() && editor && !editor.isDestroyed && !editor.focused) {
      editor.focus()
    }
  }
  function requestExit(keyLabel: string) {
    const busyStandalone = !service && tabs().some(t => t.state.phase || t.state.backgroundTasks > 0 || t.state.attaching)
    if (busyStandalone) {
      const time = performance.now()
      if (lastExit && time - lastExit < 1800) {
        renderer.destroy()
        return
      }
      lastExit = time
      notify(`独立模式有任务运行中，再按一次 ${keyLabel} 退出`)
      return
    }
    renderer.destroy()
  }
  let timer: ReturnType<typeof setTimeout>
  const notify = (text: string) => {
    clearTimeout(timer); setNotice(text); timer = setTimeout(() => setNotice(''), 3800)
  }
  if (service) {
    if (service.serverVersion !== undefined && service.serverVersion !== pkg.version) {
      notify(service.serverVersion
        ? `后台服务 (v${service.serverVersion}) 与当前 (v${pkg.version}) 版本不一致，空闲时运行 deck service restart`
        : '后台服务版本较旧，空闲时运行 deck service restart')
    }
    // Reattach inactive tabs as well: a turn may still be running after a terminal was lost.
    for (const tab of tabs()) if (tab instanceof RemoteSession && props.workspace) {
      pendingRestore.delete(tab)
      if (tab.state.id || tab.restored) void tab.reattach()
    }
    createEffect(() => {
      const saved = workspace()
      for (const tab of saved.tabs) {
        const s = tab.state
        void s.draft; void s.id; void s.images.length; void s.showThinking; void s.thinkingDisplay; void s.toolDisplay; void s.phase
      }
      const timer = setTimeout(() => {
        try { saveLast(saved) } catch { notify('无法保存工作区') }
      }, 180)
      onCleanup(() => clearTimeout(timer))
    })
  }
  const preferences = hiddenProjects().then(keys => { setHidden(keys) }).catch(() => notify('无法读取项目偏好'))
  const libraryReady = readLibrary().then(setLibrary).catch(() => notify('无法读取 Deck 项目列表'))
  async function editLibrary(edit: (data: Library) => void) {
    await libraryReady
    const data = await readLibrary()
    edit(data); await saveLibrary(data); setLibrary(data)
  }
  async function perform(run: () => Promise<void>) {
    if (busy()) return
    setBusy(true); setConfirm(undefined); setNotice('')
    try { await run() } catch (e) { notify(oneLine(String(e))) }
    finally { setBusy(false) }
  }
  const clipboard = (text?: string) => {
    if (!text) { notify('没有可复制的内容'); return }
    if (process.env.WAYLAND_DISPLAY && Bun.which('wl-copy')) {
      const clip = Bun.spawn(['wl-copy'], { stdin: new Blob([text]), stdout: 'ignore', stderr: 'ignore' })
      void clip.exited.then(code => notify(code ? '复制失败' : '已复制'))
    } else if (process.env.DISPLAY && Bun.which('xclip')) {
      const clip = Bun.spawn(['xclip', '-selection', 'clipboard'], { stdin: new Blob([text]), stdout: 'ignore', stderr: 'ignore' })
      void clip.exited.then(code => notify(code ? '复制失败' : '已复制'))
    } else notify(renderer.copyToClipboardOSC52(text) ? '已复制' : '终端未开启剪贴板')
  }
  const copy = () => {
    const text = renderer.getSelection()?.getSelectedText()
    if (text) clipboard(text)
  }
  async function attach(input?: string | Uint8Array) {
    const tab = current(), s = tab.state
    if (s.attaching) return notify('正在读取图片')
    s.attaching = true
    try {
      const source = input instanceof Uint8Array ? photo(input) : input || await readClipboard()
      const paths = typeof source === 'string' ? imagePaths(source) : []
      if (typeof source === 'string' && !paths.length && !input) {
        if (current() === tab && !editor.isDestroyed && !menu()) editor.insertText(source.replace(/\r\n?/g, '\n'))
        return
      }
      if (s.images.length + (paths.length || 1) > 8) throw Error('每条消息最多添加 8 张图片')
      const added = typeof source === 'string'
        ? await Promise.all((paths.length ? paths : [source.replace(/^(['"])(.*)\1$/, '$2')]).map(p => readPhoto(tab.cwd, p)))
        : [source]
      s.images.push(...added)
    } catch (e) { notify(e instanceof Error ? e.message : String(e)) }
    finally { s.attaching = false }
  }
  usePaste(event => {
    if (menu() || preview()) return
    const binary = event.metadata?.mimeType?.startsWith('image/')
    const value = binary ? event.bytes : decodePasteBytes(event.bytes)
    if (typeof value === 'string' && !imagePaths(value).length) return
    event.preventDefault(); event.stopPropagation()
    void attach(value)
  })
  function clearDraft() { editor.clear(); current().state.images = [] }
  renderer.on('selection', copy)
  // Sync both process cwd and OSC 7 so new terminal tabs follow the active tab.
  const isKitty = Boolean(process.env.KITTY_WINDOW_ID || process.env.TERM === 'xterm-kitty')
  const reportCwd = (cwd: string) => {
    if (!process.stdout.isTTY) return
    const uri = isKitty ? `kitty-shell-cwd://${hostname()}${cwd}` : `file://${hostname()}${encodeURI(cwd)}`
    process.stdout.write(`\x1b]7;${uri}\x07`)
  }
  createEffect(() => {
    const cwd = current().cwd
    try { process.chdir(cwd); reportCwd(cwd) }
    catch { notify(`无法同步终端目录：${short(cwd)}`) }
  })
  onCleanup(() => {
    // Bun must see Deck's bunfig.toml and Solid preload again at /restart.
    process.chdir(launchDir)
    reportCwd(launchDir)
    if (!restarting && props.onExit) {
      try { props.onExit(workspace()) } catch (error) { console.error('无法保存 Deck 工作区：', error) }
    }
    mcpController?.abort()
    renderer.off('selection', copy); clearTimeout(timer); clearTimeout(leaderTimer); catalogs.forEach(c => c.close())
    tabs().forEach(t => t.close())
    service?.close()
  })
  createEffect(() => { if (current().state.unread) current().state.unread = false })

  function dismiss() { setMenu(undefined); setQuery(''); setIndex(0); queueMicrotask(refocusEditor) }
  function show(type: Menu, initial = '') {
    batch(() => { setNotice(''); setLeader(false); setQuery(initial); setIndex(0); setMenu(type) })
  }
  function focus(tab: Session) {
    dismiss()
    if (current() === tab) return
    if (scroll && !scroll.isDestroyed) {
      current().scrollTop = scroll.scrollTop + scroll.height >= scroll.scrollHeight - 1 ? undefined : scroll.scrollTop
      current().state.draft = editor.plainText
    }
    if (!tabs().includes(tab)) setTabs([...tabs(), tab])
    setCurrent(tab)
    const report = rewindNotices.get(tab)
    if (report) { rewindNotices.delete(tab); notify(report) }
  }
  function next(dir: number) {
    const all = tabs()
    focus(all[(all.indexOf(current()) + dir + all.length) % all.length])
  }
  function unread(dir: number) {
    const all = tabs(), start = all.indexOf(current())
    for (let n = 1; n < all.length; n++) {
      const tab = all[(start + n * dir + all.length) % all.length]
      if (tab.state.unread) return focus(tab)
    }
    notify('没有未读标签页')
  }
  function fresh(cwd: string, harness: Harness) {
    const tab = newTab(harness, cwd)
    if (harness === current().harness) {
      tab.state.showThinking = current().state.showThinking
      tab.state.thinkingDisplay = current().state.thinkingDisplay
      tab.state.toolDisplay = current().state.toolDisplay
    }
    return tab
  }
  function create(cwd = current().cwd, harness = current().harness) { focus(fresh(cwd, harness)) }
  function restart() {
    const i = tabs().findIndex(t => (!service && (t.state.phase || t.state.backgroundTasks > 0)) || t.state.attaching)
    if (i >= 0) return notify(`标签 ${i+1} 正在处理任务，请等它完成或停止后再重启`)
    const exec = process.execve
    if (!exec) return notify('当前 Bun 不支持原地重启')
    current().state.draft = editor.plainText
    void perform(async () => {
      const key = await saveRestart(workspace())
      restarting = true
      renderer.destroy()
      await renderer.closed
      // Let outstanding child processes exit and restore the terminal before replacing Bun.
      process.once('beforeExit', () => {
        const nextArgs = isCompiled
          ? [process.execPath, ...(!service ? ['--standalone'] : [])]
          : [process.execPath, process.argv[1], ...(!service ? ['--standalone'] : [])]
        const nextEnv = isCompiled
          ? { ...process.env, AGENT_DECK_RESTART: key }
          : { ...process.env, AGENT_DECK_RESTART: key, AGENT_DECK_CWD: current().cwd }
        exec(process.execPath, nextArgs, nextEnv)
      })
    })
  }
  function performClose(replace: boolean, target: Session, preserveGroup = false) {
    const all = tabs(), index = all.indexOf(target)
    if (index < 0) return
    const wasRunning = !!target.state.phase || target.state.backgroundTasks > 0
    const left = all.filter(t => t !== target)
    if (replace || !left.length) left.splice(index, 0, fresh(target.cwd, target.harness))
    if (target.state.id) catalogs.find(c => c.harness === target.harness)?.invalidate()
    const wasActive = target === current()
    setTabs(left)
    if (wasActive) focus(left[Math.min(index, left.length - 1)])
    target.close({ preserveGroup })
    closed.unshift(target); closed.length = Math.min(10, closed.length)
    if (replace) notify('已切换到空白会话 · Ctrl+X R 恢复上一会话')
    else if (service && wasRunning) notify('已关闭标签页，任务仍在后台继续运行 · Ctrl+X R 或 /session 可重新查看')
  }
  function close(replace = false, target: Session = current()) {
    const all = tabs(), index = all.indexOf(target)
    if (index < 0) return
    if (target.state.attaching || target.state.rewindStage) { notify('请等待当前操作结束'); return }
    if (!service && target.state.phase) { notify('请等待当前操作结束或双击 Esc 停止任务'); return }
    if (!service && target.hasBackgroundTasks) {
      setConfirm({
        title: '该会话仍有运行中的后台任务',
        detail: `${labels[target.harness]} · ${target.state.title} — 直接关闭可能终止后台子进程`,
        index: 0,
        choices: [
          { label: '关闭标签（尽量保留后台进程）', hint: '仅退出 ACP 主进程，不强杀整个进程组', run: async () => { performClose(replace, target, true) } },
          { label: '关闭并终止整个进程组', danger: true, hint: '发送 SIGTERM/SIGKILL 到该会话进程组', run: async () => { performClose(replace, target, false) } },
        ],
      })
      return
    }
    performClose(replace, target)
  }
  function reopen() {
    const tab = closed.shift()
    if (!tab) return notify('没有关闭过的标签页')
    const existing = tabs().find(t => tab.state.id && t.harness === tab.harness && t.state.id === tab.state.id)
    if (existing) return focus(existing)
    focus(tab)
    if (tab instanceof RemoteSession) void tab.reattach()
    else if (tab.state.id) void tab.resume()
  }
  function chooseHarness(cwd = '') { setNewProject(cwd); show('harness') }
  function switchHarness(h: Harness) {
    const old = current(), s = old.state
    if (newProject() || s.id || s.phase || s.messages.length || s.attaching) { create(newProject() || old.cwd, h); return }
    const tab = newTab(h, old.cwd)
    tab.state.draft = editor.plainText
    tab.state.images = s.images.slice()
    setTabs(tabs().map(t => t === old ? tab : t)); focus(tab); old.close()
  }
  function searchHistory(type: 'session' | 'project', search: string, harness: Source) {
    setSource(harness)
    show(type, search)
    for (const catalog of activeCatalogs()) void catalog.refresh(current().cwd)
  }
  function history(cwd = current().cwd, search = '', harness: Source = current().harness) {
    scopedProject = cwd || current().cwd
    setScope(cwd); searchHistory('session', search, harness)
  }
  function sessionCommand(arg: string) {
    if (!arg) return history()
    const [first, ...rest] = arg.trim().split(/\s+/)
    const harness = sources.find(h => h === first.toLowerCase())
    history('', harness ? rest.join(' ') : arg, harness)
  }
  function browse(search = '') { setShowAll(false); searchHistory('project', search, current().harness) }
  async function toggleProject() {
    const key = rows()[selected()]?.projectKey
    if (!key || saving) return
    saving = true
    try {
      await preferences
      const next = new Set(hidden())
      if (next.has(key)) next.delete(key); else next.add(key)
      await saveHidden(next)
      setHidden(next)
    } catch { notify('无法保存项目偏好') }
    finally { saving = false }
  }
  function chooseSource() {
    const type = menu()
    if (type !== 'session' && type !== 'project') return
    previousSearch = { type, query: query(), index: index() }
    show('source')
  }
  function restoreSearch(harness = source()) {
    const same = harness === source()
    searchHistory(previousSearch.type, previousSearch.query, harness)
    if (same) setIndex(previousSearch.index)
  }
  function load(entry: Entry, draft = '', images: Photo[] = []) {
    const found = tabs().find(t => t.harness === entry.harness && t.state.id === entry.id)
    if (found) return focus(found)
    if (!directory(entry.cwd)) { notify(`目录已不存在：${short(entry.cwd)}`); return }
    const tab = newTab(entry.harness, entry.cwd, entry)
    tab.state.draft = draft; tab.state.images = images
    tab.acquire = () => catalogFor(entry.harness).take(entry.cwd)
    focus(tab); void tab.resume()
  }
  function newInProject() {
    const cwd = scope() || rows()[selected()]?.entry?.cwd || current().cwd
    if (!directory(cwd)) return notify('项目目录不存在')
    const h = source()
    if (h === 'all') chooseHarness(cwd); else create(cwd, h)
  }
  async function addProject(cwd: string) {
    await createProject(cwd)
    await editLibrary(data => {
      if (!data.projects.includes(cwd)) data.projects.push(cwd)
      data.removed = data.removed.filter(p => p !== cwd)
    })
    await preferences
    const keys = new Set(hidden())
    for (const h of sources) keys.delete(`${h}:${cwd}`)
    await saveHidden(keys); setHidden(keys)
    const h = source()
    if (h === 'all') chooseHarness(cwd); else create(cwd, h)
  }
  function removeProject(cwd: string) {
    if (library().removed.includes(cwd)) return void perform(() => editLibrary(data => {
      data.removed = data.removed.filter(p => p !== cwd)
      if (!data.projects.includes(cwd)) data.projects.push(cwd)
    }))
    const openTabs = tabs().filter(t => t.cwd === cwd)
    if (openTabs.some(t => t.state.phase || t.state.attaching)) {
      return notify('该项目下有会话正在运行，请先停止任务')
    }
    const projectEntries = [...new Map(
      catalogs.flatMap(c => c.entries).filter(e => e.cwd === cwd).map(e => [identity(e), e]),
    ).values()]
    const countBy = (h: Harness) => projectEntries.filter(e => e.harness === h).length
    const summaryParts = harnesses.map(h => countBy(h) ? `${labels[h]} ${countBy(h)}` : '').filter(Boolean)
    const sessionSummary = projectEntries.length ? `共 ${projectEntries.length} 个会话（${summaryParts.join(' · ')}）` : '当前无原生会话'

    const closeProjectTabs = () => {
      for (const open of tabs().filter(t => t.cwd === cwd)) open.close()
      for (let i = closed.length - 1; i >= 0; i--) if (closed[i].cwd === cwd) closed.splice(i, 1)
      const left = tabs().filter(t => t.cwd !== cwd)
      if (!left.length) left.push(newTab(current().harness, launchDir))
      setTabs(left)
      if (current().cwd === cwd) focus(left.at(-1)!)
    }

    const purgeSessionsAndUnlist = async () => {
      closeProjectTabs()
      const del = (entry: Entry) => service ? service.call('delete', { entry }) : deleteSession(entry)
      const { deleted, failed } = await deleteProjectSessions(projectEntries, del)
      for (const h of new Set(projectEntries.map(e => e.harness))) {
        catalogFor(h).invalidate()
        void catalogFor(h).refresh(launchDir)
      }
      await editLibrary(data => {
        data.projects = data.projects.filter(p => p !== cwd)
        if (!data.removed.includes(cwd)) data.removed.push(cwd)
      })
      if (failed.length) throw Error(`已删 ${deleted} 个会话，${failed.length} 个失败：${failed[0]}`)
      return deleted
    }

    void inspectGitRepo(cwd).then(gitInfo => {
      const choices: ConfirmChoice[] = [
        {
          label: '1. 删除项目下全部会话（保留磁盘文件）',
          hint: sessionSummary,
          run: async () => {
            const deleted = await purgeSessionsAndUnlist()
            notify(deleted ? `已删除 ${deleted} 个会话并移除项目` : '已移除项目（无原生会话）')
          },
        },
      ]
      if (gitInfo.isRepo && gitInfo.isRoot) {
        const gitHint = gitInfo.dirtyCount || gitInfo.untrackedCount
          ? `将还原 ${gitInfo.dirtyCount} 处修改、删除 ${gitInfo.untrackedCount} 个未追踪项`
          : 'Git 工作区当前干净'
        choices.push({
          label: `${choices.length + 1}. 删除全部会话 + Git 清理未提交改动与新建文件`,
          hint: gitHint,
          danger: true,
          run: async () => {
            const deleted = await purgeSessionsAndUnlist()
            await gitCleanProject(cwd)
            notify(`已删 ${deleted} 个会话并完成 Git 清理`)
          },
        })
      }
      if (directory(cwd) && !isProtectedDirectory(cwd)) {
        choices.push({
          label: `${choices.length + 1}. 删除全部会话 + 整目录移入系统回收站`,
          hint: '使用 gio trash，可从系统回收站恢复',
          danger: true,
          run: async () => {
            const deleted = await purgeSessionsAndUnlist()
            process.chdir(launchDir)
            await trashProjectDirectory(cwd)
            notify(`已删 ${deleted} 个会话并将目录移入回收站`)
          },
        })
      }
      setConfirm({ title: '删除项目及关联内容', detail: `${short(cwd)}  ·  ${sessionSummary}`, choices, index: 0 })
    })
  }
  function removeSession(entry: Entry) {
    const same = (t: Session) => t.harness === entry.harness && t.state.id === entry.id
    const open = tabs().find(same)
    if (open?.state.phase || open?.state.attaching) return notify('会话仍在运行，请先停止任务')
    if (open && (open.state.draft || open.state.images.length)) return notify('请先保存或清空该会话的草稿')
    setConfirm({ title: `永久删除 ${labels[entry.harness]} 会话？`, detail: `${entry.title} · ${short(entry.cwd)}`, run: async () => {
      open?.close()
      try { await (service ? service.call('delete', { entry }) : deleteSession(entry)) } catch (e) { if (open) void open.resume(); throw e }
      for (let i = closed.length - 1; i >= 0; i--) if (same(closed[i])) closed.splice(i, 1)
      if (open) {
        const left = tabs().filter(t => t !== open)
        if (!left.length) left.push(newTab(open.harness, open.cwd))
        setTabs(left); if (open === current()) focus(left.at(-1)!)
      }
      await catalogFor(entry.harness).forget(entry.id)
      notify('已删除会话')
    } })
  }
  function undo(search: string) {
    const s = current().state
    if (s.phase || s.attaching) return notify('请等待当前操作结束')
    if (!s.id || !s.messages.some(m => m.kind === 'user')) return notify('当前没有可撤回的提问')
    show('undo', search)
  }
  async function backgroundRewind(tab: Session, index: number) {
    const s = tab.state, message = s.messages[index]
    const text = message.text, images = messagePhotos(message)?.slice() ?? []
    dismiss(); promptHistory.delete(tab); reveal('bottom')
    fill(text); s.images = images; setSlashHidden(true)
    const original = s.images.slice()
    let report = '已回退 · 可以重新发送'
    try {
      await tab.rewind(index)
      catalogFor(tab.harness).invalidate()
      tab.jumps.length = 0
    } catch (e) {
      report = oneLine(e instanceof Error ? e.message : String(e))
      // Discard only our automatic fill; typing and attachments belong to the user.
      if (s.draft === text && s.images.length === original.length && s.images.every((image, i) => image === original[i])) {
        s.images = []; s.draft = ''
        if (current() === tab && !editor.isDestroyed) editor.clear()
      }
    }
    if (!tabs().includes(tab) || editor.isDestroyed) return
    if (current() === tab) notify(report)
    else { rewindNotices.set(tab, report); s.unread = true }
  }
  function rewind(i: number) {
    const tab = current(), s = tab.state, m = s.messages[i]
    if (m?.kind !== 'user') return notify('请选择你的提问')
    if (s.phase || s.attaching) return notify('请等待当前操作结束')
    if (editor.plainText || s.images.length) return notify('请先保存或清空当前草稿')
    const count = s.messages.slice(i).filter(row => row.kind === 'user').length
    const hint = tab.capabilities.redo ? '发送前可 /redo' : '不可重做'
    setConfirm({ title: `撤回这条及之后共 ${count} 条提问和回复？保留文件 · ${hint}`,
      detail: oneLine(m.text) || '[图片]', run: async () => {
        if (tab !== current() || s.messages[i] !== m || s.phase || s.attaching || editor.plainText || s.images.length) throw Error('会话或草稿已变化')
        if (tab.capabilities.backgroundRewind) return void backgroundRewind(tab, i)
        const images = messagePhotos(m)?.slice() ?? []
        await tab.rewind(i)
        catalogFor(tab.harness).invalidate()
        dismiss(); promptHistory.delete(tab); tab.jumps.length = 0; reveal('bottom')
        fill(m.text); s.images = images
        if (s.revertID) restoredDraft.set(tab, { text: m.text, images: s.images.slice() })
        notify(s.revertID ? '已回退 · 发送前可用 /redo 或 Ctrl+P 恢复' : '已回退 · 可以修改后重新发送')
      } })
  }
  function redo() {
    const tab = current(), s = tab.state
    if (!s.revertID || s.phase || s.attaching) return notify('当前没有可恢复的回退')
    void perform(async () => {
      await tab.redo()
      const restored = restoredDraft.get(tab)
      if (restored && editor.plainText === restored.text && s.images.length === restored.images.length &&
          s.images.every((image, i) => image === restored.images[i])) clearDraft()
      restoredDraft.delete(tab); promptHistory.delete(tab); tab.jumps.length = 0; reveal('bottom')
      notify('已恢复撤回的对话')
    })
  }
  function fromPrompt(editOnly: boolean) {
    const tab = current(), i = rows()[selected()]?.message
    if (i == null) return
    const m = tab.state.messages[i]
    if (m?.kind !== 'user') return notify('请选择你的提问')
    if (!editOnly && tab.harness === 'agy') return rewind(i)
    const images = messagePhotos(m)?.slice() ?? []
    if (editOnly) {
      dismiss(); editor.insertText(m.text); tab.state.images.push(...images); return
    }
    if (tab.state.phase) return notify('请等待当前操作结束')
    const branch = tab.harness === 'opencode' && i > 0 || tab.codex && m.previousTurn
    setConfirm({ title: branch ? '从该提问之前分支？保留原会话和文件' : '在空白会话重写这条提问？不带之前的上下文',
      detail: oneLine(m.text) || '[图片]', run: async () => {
        if (!branch) {
          const next = newTab(tab.harness, tab.cwd)
          next.state.draft = m.text; next.state.images = images; focus(next); return
        }
        const entry = await branchBefore(tab, i)
        catalogFor(entry.harness).invalidate(); load(entry, m.text, images)
      } })
  }
  async function configure(kind: Setting, cycle = 0, arg = '') {
    const tab = current()
    if (tab.state.phase) { notify('请等待当前操作结束'); return }
    if (!tab.capabilities.mode && kind === 'mode') { notify(`${labels[tab.harness]} 未提供此模式列表`); return }
    const values = await tab.options(kind)
    if (current() !== tab || menu()) return
    if (!values.length) { notify('当前 Harness 未返回可选项'); return }
    if (arg) {
      const key = arg.trim().toLowerCase()
      const choice = values.find(v => v.id.toLowerCase() === key || v.name.toLowerCase() === key)
      if (!choice) { setChoices(values); show(kind); notify(`未找到 ${arg}，请从列表选择`); return }
      await selectSetting(tab, kind, choice.id)
      if (current() === tab && tab.state[kind] === choice.id) notify(`已选择 ${choice.name}`)
      return
    }
    if (cycle && kind === 'model') {
      const used = recent.get(tab.harness) ?? []
      const ring = [...new Set([...used, tab.state.model])].filter(id => values.some(v => v.id === id))
      if (ring.length < 2) { setChoices(values); show(kind); return }
      const target = ring[(ring.indexOf(tab.state.model) + cycle + ring.length) % ring.length]
      await tab.select(kind, target)
      return
    }
    if (cycle) {
      const i = values.findIndex(v => v.id === tab.state[kind])
      const choice = values[i < 0 ? 0 : (i + cycle + values.length) % values.length]
      await tab.select(kind, choice.id)
      if (current() === tab && tab.state[kind] === choice.id) notify(choice.name)
      return
    }
    setChoices(values); show(kind)
  }
  async function selectSetting(tab: Session, kind: Setting, id: string) {
    const previous = tab.state.model
    await tab.select(kind, id)
    if (kind === 'model' && tab.state.model === id) {
      const models = [id, previous, ...(recent.get(tab.harness) ?? [])].filter(Boolean)
      recent.set(tab.harness, [...new Set(models)].slice(0, 10))
    }
  }
  function backendCommands(search = '') {
    const tab = current()
    show('plugins', search)
    if (tab.codex && !tab.state.phase && !tab.state.id) void tab.resume()
  }
  function thinking(arg: string) {
    const tab = current(), s = tab.state
    const key = arg.trim().toLowerCase()
    const next = !key
      ? (s.thinkingDisplay === 'summary' ? 'full' : s.thinkingDisplay === 'full' ? 'off' : 'summary')
      : key === 'on' || key === 'full' ? 'full'
      : key === 'off' || key === 'hide' ? 'off'
      : key === 'summary' || key === 'compact' ? 'summary'
      : undefined
    if (!next) return notify('用法：/think summary | full | off · 强度用 /effort')
    s.thinkingDisplay = next
    s.showThinking = next === 'off' ? false : true
    const label = tab.capabilities.thinking === 'summary' ? '思考摘要' : '思考'
    notify(next === 'summary' ? `${label}：单行折叠摘要（点击展开）` : next === 'full' ? `${label}：全文展开` : `已隐藏${label}`)
  }
  function tools(arg: string) {
    const s = current().state
    const key = arg.trim().toLowerCase()
    const next = !key
      ? (s.toolDisplay === 'compact' ? 'hide' : s.toolDisplay === 'hide' ? 'full' : 'compact')
      : key === 'compact' ? 'compact'
      : key === 'hide' || key === 'off' ? 'hide'
      : key === 'full' || key === 'on' ? 'full'
      : undefined
    if (!next) return notify('用法：/tools compact | hide | full')
    s.toolDisplay = next
    notify(next === 'compact' ? '工具显示：紧凑合并（点击展开）' : next === 'hide' ? '工具显示：隐藏已完成操作' : '工具显示：逐条展开')
  }
  function recall(dir: number) {
    const tab = current()
    const messages = tab.state.messages.filter(m => m.kind === 'user')
    if (!messages.length) return
    const cursor = promptHistory.get(tab) ?? { at: messages.length, draft: editor.plainText }
    cursor.at = Math.max(0, Math.min(messages.length, cursor.at + dir))
    const value = messages[cursor.at]?.text ?? cursor.draft
    editor.setText(value); editor.cursorOffset = Bun.stringWidth(value) + value.split('\n').length - 1
    if (cursor.at < messages.length) promptHistory.set(tab, cursor)
    else promptHistory.delete(tab)
  }
  const actions: Action[] = []
  function add(group: string, name: string, title: string, keys: string, run: Action['run']) {
    actions.push({ group, name, title, keys: keys ? keys.split(',') : [], run })
  }
  async function performRename(tab: Session, raw: string) {
    const title = oneLine(raw).slice(0, 180)
    if (!title) return notify('会话名称不能为空')
    try {
      await tab.rename(title)
      if (tab.state.id) catalogFor(tab.harness).renameEntry(tab.state.id, title)
      notify(`已重命名为「${title}」`)
    } catch (e) { notify(oneLine(String(e))) }
  }
  function renameSession(arg = '') {
    const tab = current()
    const trimmed = oneLine(arg)
    if (trimmed) { void performRename(tab, trimmed); return }
    show('rename', tab.state.title === '新会话' ? '' : tab.state.title)
  }
  function refreshMcp(force = false) {
    const tab = current()
    mcpController?.abort()
    const controller = mcpController = new AbortController()
    setMcpLoading(true)
    void inspectMcp(tab, controller.signal, { force }).then(report => {
      if (mcpController === controller && !controller.signal.aborted) setMcpReport(report)
    }, error => {
      if (mcpController === controller && !controller.signal.aborted) {
        setMcpReport({ items: [], error: oneLine(error instanceof Error ? error.message : String(error)) })
      }
    }).finally(() => {
      if (mcpController === controller) setMcpLoading(false)
    })
  }
  function openMcp() {
    setMcpReport({ items: [] })
    show('mcp')
    refreshMcp(false)
  }
  add('常用', 'session', '切换会话', 'ctrl+x l,ctrl+s', sessionCommand)
  add('常用', 'model', '切换模型', 'ctrl+x m', arg => void configure('model', 0, arg))
  add('常用', 'harness', '切换 Harness', 'ctrl+x h', arg => {
    const h = harnesses.find(k => k === arg.toLowerCase())
    if (h) { setNewProject(''); switchHarness(h) } else chooseHarness()
  })
  add('常用', 'project', '打开项目', 'ctrl+o', arg => browse(arg))
  add('常用', 'plugins', '后端命令与扩展', 'ctrl+x p', backendCommands)
  add('常用', 'mcp', '查看 MCP 服务器状态', '', openMcp)
  add('常用', 'shortcuts', '查看快捷键', 'f1', () => show('shortcuts'))
  add('会话', 'new', '新建会话', 'ctrl+x n,ctrl+n', () => create())
  add('会话', 'rename', '重命名当前会话', 'ctrl+r', arg => renameSession(arg))
  add('会话', 'btw', '临时提问，不打断当前任务', '', () => submitSide('/btw'))
  add('会话', 'clear', '在当前标签清空上下文，保留历史', '', () => close(true))
  add('会话', 'undo', '回退对话并重编提问，保留文件', 'esc esc', undo)
  add('会话', 'redo', '恢复已撤回的 OpenCode 对话', '', redo)
  add('会话', 'compact', '压缩当前 Codex 上下文', '', () => {
    const tab = current()
    if (tab.state.phase) return notify('请等待当前操作结束')
    if (!tab.state.id || !tab.state.messages.length) return notify('当前没有可压缩的对话')
    void tab.compact()
  })
  add('会话', 'new-project', '新建或添加项目', '', arg => { setSource(current().harness); show('folder', arg) })
  add('会话', 'remove-project', '从 Deck 移除当前项目', '', () => removeProject(current().cwd))
  add('会话', 'delete-session', '删除当前会话', '', () => {
    const t = current(), { id, title } = t.state
    if (!id) return notify('空白标签可以用 Ctrl+W 关闭')
    removeSession({ id, title, cwd: t.cwd, harness: t.harness, updated: Date.now() })
  })
  add('会话', 'all-sessions', '搜索所有 Harness 的主会话', '', arg => history('', arg, 'all'))
  add('会话', 'prompts', '复用历史提问', '', arg => show('prompts', arg))
  add('会话', 'find', '查找提问与会话内容', 'ctrl+x f,super+f', arg => { setFullText(false); show('find', arg) })
  add('会话', 'timeline', '会话时间线', 'ctrl+x g', () => show('timeline'))
  add('会话', 'copy', '复制最后一条回复', 'ctrl+x y', () => clipboard(current().btw.answer || current().state.messages.findLast(m => m.kind === 'assistant')?.text))
  add('会话', 'copy-id', '复制会话 ID', '', () => clipboard(current().state.id))
  add('会话', 'copy-prompt', '复制最后一条提问', '', () => clipboard(current().state.messages.findLast(m => m.kind === 'user')?.text))
  add('会话', 'copy-chat', '复制会话对话', '', () => clipboard(current().state.messages.filter(m => m.kind === 'user' || m.kind === 'assistant')
    .map(m => `${m.kind === 'user' ? 'User' : 'Assistant'}:\n${m.text}`).join('\n\n')))
  add('会话', 'copy-path', '复制项目路径', '', () => clipboard(current().cwd))
  add('会话', 'status', '查看状态', 'ctrl+x s', () => show('status'))
  add('会话', 'reload', '强制重连并同步会话历史', '', () => {
    const tab = current()
    if (!tab.state.id) { notify('当前会话尚未建立'); return }
    if (tab.hasBackgroundTasks) {
      setConfirm({
        title: '当前会话有未结束的后台任务',
        detail: `${labels[tab.harness]} · ${tab.state.title} — 强制重连会断开当前 ACP 进程`,
        index: 0,
        choices: [
          { label: '重连并尽量保留后台进程', hint: '不强杀整个进程组，随后重新加载历史', run: async () => { await tab.reload({ preserveGroup: true }) } },
          { label: '强制重连并终止整个进程组', danger: true, hint: '会终止该会话派生的后台任务', run: async () => { await tab.reload({ preserveGroup: false }) } },
        ],
      })
      return
    }
    void tab.reload()
  })
  add('会话', 'usage', '查看账户余量与重置时间', '', () => usage())
  add('会话', 'credits', '查看 AGY 剩余 G1 积分', '', () => usage('credits'))
  add('会话', 'sidebar', '切换侧栏', 'ctrl+x b,ctrl+b', () => setSidebar(v => !v))
  add('会话', 'tools', '切换工具显示 · compact / hide / full', 'ctrl+x o', tools)
  add('标签页', 'tabs', '切换标签页', 'ctrl+x t', () => show('tabs'))
  add('标签页', 'next', '下一个标签页', 'alt+j,ctrl+tab,alt+down', () => next(1))
  add('标签页', 'previous', '上一个标签页', 'alt+k,ctrl+shift+tab,alt+up', () => next(-1))
  add('标签页', 'next-unread', '下一个未读标签页', 'alt+shift+down', () => unread(1))
  add('标签页', 'prev-unread', '上一个未读标签页', 'alt+shift+up', () => unread(-1))
  add('标签页', 'close', '关闭标签页', 'ctrl+x w,ctrl+w', () => close())
  add('标签页', 'reopen', '重新打开关闭的标签页', 'ctrl+x r', reopen)
  for (const h of harnesses) {
    add('Harness', `new-${h}`, `新建 ${labels[h]} 标签页`, '', () => create(current().cwd, h))
    add('Harness', `sessions-${h}`, `搜索 ${labels[h]} 主会话`, '', arg => history('', arg, h))
  }
  add('模型', 'mode', '选择 Agent / 模式', 'ctrl+x a', arg => void configure('mode', 0, arg))
  add('模型', 'cycle-agent', '下一个 Agent / 模式', 'shift+tab', () => void configure('mode', 1))
  add('模型', 'thinking', '切换思考显示 · summary / full / off', 'ctrl+x k', thinking)
  add('模型', 'effort', '选择思考强度', '', arg => void configure('effort', 0, arg))
  add('模型', 'cycle-effort', '切换思考强度', 'ctrl+t', () => void configure('effort', 1))
  add('模型', 'next-model', '下一个最近使用的模型', 'f2', () => void configure('model', 1))
  add('模型', 'previous-model', '上一个最近使用的模型', 'shift+f2', () => void configure('model', -1))
  add('浏览', 'top', '跳到开头', 'ctrl+g,alt+home', () => reveal(0))
  add('浏览', 'back', '返回跳转前的位置', 'alt+left,ctrl+x u', () => {
    if (current().jumps.length) reveal('back'); else notify('没有更早的跳转位置')
  })
  add('浏览', 'bottom', '跳到末尾', 'ctrl+alt+g', () => reveal('bottom'))
  add('浏览', 'last-user', '跳到最后一条提问', 'alt+end', () => reveal(current().state.messages.findLastIndex(m => m.kind === 'user')))
  for (const [dir, label, n] of [['up', '上', -1], ['down', '下', 1]] as const) {
    add('浏览', `page-${dir}`, `向${label}翻页`, n < 0 ? 'pageup,ctrl+alt+b' : 'pagedown,ctrl+alt+f', () => scroll.scrollBy(n * Math.max(1, scroll.height - 2)))
    add('浏览', `half-${dir}`, `向${label}半页`, n < 0 ? 'ctrl+alt+u' : 'ctrl+alt+d', () => scroll.scrollBy(n * Math.max(1, Math.floor(scroll.height / 2))))
    add('浏览', `line-${dir}`, `向${label}一行`, n < 0 ? 'ctrl+alt+y' : 'ctrl+alt+e', () => scroll.scrollBy(n))
  }
  add('输入', 'undo-input', '撤销输入', 'ctrl+z,f6', () => editor.undo())
  add('输入', 'redo-input', '重做输入', 'ctrl+y,f7', () => editor.redo())
  add('输入', 'image', '粘贴图片或文本 · /image 路径', 'ctrl+v', path => void attach(path))
  add('输入', 'preview', '预览最后一张图片', 'ctrl+x i', () => {
    const s = current().state
    let image = s.images.at(-1)
    for (let i = s.messages.length - 1; !image && i >= 0; i--) image = messagePhotos(s.messages[i])?.at(-1)
    if (image) setPreview(image); else notify('暂无图片')
  })
  add('输入', 'clear-input', '清空输入 / 空输入退出', 'ctrl+c', clearDraft)
  add('输入', 'steer', '强行注入 / 立即插话（steer）', 'ctrl+return', arg => steerNow(arg))
  add('输入', 'stop', '停止当前任务', 'esc esc', () => current().stop())
  add('应用', 'commands', '打开命令面板', 'ctrl+p', () => show('commands'))
  add('应用', 'restart', '重启 Agent Deck 并恢复标签页', '', restart)
  if (service) add('应用', 'detach', '保留后台任务，暂离 Deck', 'ctrl+x d', () => renderer.destroy())
  add('应用', 'quit', '退出 Agent Deck', 'ctrl+x q,ctrl+q', () => requestExit('Ctrl+Q'))
  const commands = new Map(actions.map(a => [a.name, a]))
  const bindings = new Map(actions.flatMap(a => a.keys.map(key => [key, a] as const)))
  const available = (a: Action) => (a.name !== 'credits' || current().harness === 'agy') &&
    (a.name !== 'redo' || current().capabilities.redo && !!current().state.revertID) &&
    (a.name !== 'compact' || current().capabilities.compact) && (a.name !== 'thinking' || !!current().capabilities.thinking) &&
    (current().capabilities.mode || (a.name !== 'mode' && a.name !== 'cycle-agent'))
  const commandAliases = createMemo<Record<string, string>>(() => current().harness === 'opencode' ? aliases : {
    ...aliases, quota: 'usage', resume: 'session', skills: 'plugins', think: 'thinking', context: 'status',
  })
  const canonical = (name: string) => Object.hasOwn(commandAliases(), name) ? commandAliases()[name] : name
  const nativePrefix = (tab: Session, name: string) => tab.capabilities.commandPrefix + name
  function fill(text: string) {
    editor.setText(text)
    editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(text.length)
    current().state.draft = text
    setCursorIndex(text.length)
  }
  // Intercept even multiline questions and Ctrl+Enter before either main-turn path.
  function submitSide(text: string) {
    if (!/^\/btw(?:\s|$)/.test(text)) return false
    const tab = current(), question = text.slice(4).trim()
    if (tab.btw.pending) notify('临时提问正在回答中 · Esc 取消')
    else if (!question) fill('/btw ' + (slashToken(editor.plainText.trim()) ? '' : editor.plainText))
    else {
      promptHistory.delete(tab)
      editor.clear()
      void tab.askSide(question)
    }
    return true
  }
  function steerNow(arg = '') {
    const tab = current()
    if (!arg && submitSide(editor.plainText.trim())) return
    if (tab.state.attaching) return notify('图片读取中，请稍后发送')
    const raw = arg || editor.plainText
    const text = raw.trim()
    const images = tab.state.images.slice()
    if (!text && !images.length) {
      const firstQueued = tab.state.queued[0]
      if (firstQueued && tab.state.phase === '生成中') {
        void tab.steerQueued(firstQueued.id)
        notify(`已通过 ${labels[tab.harness]} steer 注入队列首条（不中断当前工具）`)
        return
      }
      return notify('请输入要插入的内容，或先在队列中添加消息')
    }
    if (tab.state.phase && tab.state.phase !== '生成中') return notify('当前操作尚未完成，草稿已保留')
    promptHistory.delete(tab)
    tab.state.images = []
    if (!arg) editor.clear()
    if (tab.state.phase !== '生成中') {
      reveal('bottom')
      void tab.send(text, images)
      return
    }
    void tab.steer(text, images)
    notify(`已通过 ${labels[tab.harness]} steer 注入当前回合（不中断当前工具）`)
  }
  function submit(raw: string) {
    const text = raw.trim()
    if (submitSide(text)) return
    if (!text && !current().state.images.length) return
    if (!current().state.images.length && (text === 'exit' || text === 'quit' || text === ':q')) {
      editor.clear()
      requestExit('Enter')
      return
    }
    const match = /^\/(\S*)[ \t]*([^\n]*)$/.exec(text)
    if (match) {
      const name = canonical(match[1])
      const action = commands.get(name)
      if (name === 'detach' && !action) { editor.clear(); return notify('独立模式不支持暂离，请直接运行 deck') }
      if (name === 'redo' && !current().state.revertID) { editor.clear(); return notify('当前没有可恢复的回退') }
      if (!name || (action && available(action))) {
        editor.clear()
        if (!name) show('commands')
        else action!.run(match[2])
        return
      }
      if (current().harness !== 'opencode' && /^[a-z][\w-]*$/i.test(match[1]) && !directory('/' + match[1]) &&
          !current().state.commands.some(c => c.name === match[1])) {
        notify('未找到该命令 · Ctrl+P 查看可用命令')
        return
      }
    }
    const tab = current()
    if (tab.state.attaching) return notify('图片读取中，请稍后发送')
    if (tab.state.phase && tab.state.phase !== '生成中') { notify('当前操作尚未完成，草稿已保留'); return }
    promptHistory.delete(tab)
    const images = tab.state.images.slice()
    const native = match && tab.state.commands.some(c => c.name === match[1])
    const payloadText = native ? nativePrefix(tab, text.slice(1)) : text
    if (tab.state.phase === '生成中') {
      tab.state.images = []
      editor.clear()
      void tab.enqueue(payloadText, images)
      notify(`已加入待发队列，当前回合结束后自动发送`)
      return
    }
    const before = tab.state.messages.length
    tab.state.images = []
    editor.clear(); reveal('bottom')
    void tab.send(payloadText, images).then(() => {
      if (!tab.state.revertID) restoredDraft.delete(tab)
      if (!tab.state.messages.slice(before).some(m => m.kind === 'user') && !tab.state.draft) {
        tab.state.images.unshift(...images)
        tab.state.draft = raw
        if (current() === tab && !editor.isDestroyed) editor.setText(raw)
      }
    })
    // Preserve the service key even if the terminal disappears during the first handshake.
    if (service && !tab.state.id) {
      try { saveLast(workspace()) } catch { notify('无法保存工作区') }
    }
  }

  const entries = createMemo(() => {
    revision()
    const all = new Map(activeCatalogs().flatMap(c => c.entries).map(e => [identity(e), e]))
    for (const t of tabs()) {
      if (!included(t.harness)) continue
      const { id, title } = t.state
      if (!id) continue
      const e = { id, title, cwd: t.cwd, harness: t.harness, updated: Date.now() }
      all.set(identity(e), e)
    }
    return [...all.values()]
  })
  const projectList = createMemo(() => {
    if (menu() !== 'project') return []
    const open = tabs().filter(t => included(t.harness)).map(t => t.cwd)
    if (included(current().harness)) open.unshift(current().cwd)
    open.push(...library().projects, ...library().removed)
    const recent = [...entries()].sort((a, b) => b.updated - a.updated)
    return projects(recent, open).map(p => ({ ...p, exists: directory(p.cwd), key: `${source()}:${p.cwd}` }))
  })
  const dateFormat = new Intl.DateTimeFormat('zh-CN')
  const searchIndex = createMemo(() => {
    const type = menu()
    if (type !== 'find' && type !== 'prompts' && type !== 'timeline' && type !== 'undo') return []
    const messages = current().state.messages, all = type === 'find' && fullText()
    const hits: { i: number; text: string; lower: string; hint: string }[] = []
    const roles = { user: '我', assistant: '回复', tool: '工具', info: '提示', error: '错误' }
    let question = 0
    messages.forEach((m, i) => {
      if (m.kind !== 'user' && !all) return
      const text = oneLine(m.detail ? `${m.text} ${m.detail}` : m.text) || (m.images?.length || m.historyImages?.length ? '[图片]' : '')
      const hint = m.kind === 'user' ? `提问 ${++question}` : `${roles[m.kind]} ${i + 1}`
      hits.push({ i, text, lower: text.toLowerCase(), hint })
    })
    hits.reverse()
    return all ? [...hits.filter(e => messages[e.i].kind === 'user'), ...hits.filter(e => messages[e.i].kind !== 'user')] : hits
  })
  function backendRows(tab: Session, q: string): Row[] {
    return tab.state.commands.filter(c => matches(q, '/' + c.name, c.description, labels[tab.harness], tab.capabilities.commandPrefix === '$' ? 'skills 技能 $' + c.name : '')).map(c => ({
      title: nativePrefix(tab, c.name), hint: c.description, group: labels[tab.harness], run: () => {
        dismiss()
        const prefix = nativePrefix(tab, c.name) + ' '
        editor.setText(prefix + (slashToken(editor.plainText) ? '' : editor.plainText)); editor.cursorOffset = Bun.stringWidth(prefix)
      },
    }))
  }
  const slashToken = (text: string) => /^\/[^\s/]*$/u.test(text)
  const token = createMemo(() => slashToken(current().state.draft) ? current().state.draft : '')
  const mention = createMemo(() => token() || menu() ? undefined : activeMention(current().state.draft, cursorIndex()))
  createEffect(() => {
    token(); mention()?.start; mention()?.query; current()
    setSlashIndex(0); setSlashHidden(false)
  })
  const completing = createMemo(() => Boolean((token() || mention()) && !slashHidden() && !menu()))
  createEffect(() => {
    const tab = current()
    if (!completing() && menu() !== 'commands' && menu() !== 'plugins') return
    if (token()) {
      const local = commands.get(canonical(token().slice(1)))
      if (local && available(local)) return
    }
    const timer = setTimeout(() => void tab.loadCommands(), tab.harness === 'agy' ? 150 : 0)
    onCleanup(() => clearTimeout(timer))
  })
  createEffect(() => {
    const m = mention()
    if (!m || slashHidden() || menu()) return
    const cwd = current().cwd
    const controller = new AbortController()
    setWorkspaceLoading(true)
    void listWorkspaceEntries(cwd, controller.signal).then(items => {
      if (!controller.signal.aborted) setWorkspaceFiles(items)
    }).finally(() => {
      if (!controller.signal.aborted) setWorkspaceLoading(false)
    })
    onCleanup(() => controller.abort())
  })
  type ActiveSuggestion = Suggestion & { mention?: MentionEntry }
  const suggestions = createMemo((): ActiveSuggestion[] => {
    if (!completing()) return []
    const m = mention()
    if (m) {
      return rankMentions(m.query, workspaceFiles(), current().state.commands).map(entry => ({
        name: entry.value,
        detail: entry.detail,
        local: false,
        prefix: '@' as const,
        mention: entry,
      }))
    }
    const q = token().slice(1).toLowerCase()
    const local = actions.filter(available).map(a => {
      const alias = Object.keys(commandAliases()).find(k => commandAliases()[k] === a.name && q && k.startsWith(q) && (k === q || !a.name.startsWith(q)))
      return { name: alias ?? a.name, detail: a.title, local: true, prefix: '/' as const }
    })
    const remote = current().state.commands.filter(c => {
      const action = commands.get(canonical(c.name))
      return !action || !available(action)
    })
      .map(c => ({ name: c.name, detail: c.description, local: false, prefix: '/' as const }))
    const candidates = [...local, ...remote]
    return candidates.map(c => ({ ...c, rank: matchRank(c.name, q, c.detail) }))
      .filter(c => Number.isFinite(c.rank)).sort((a, b) => a.rank - b.rank || (q ? 0 : a.name.localeCompare(b.name)))
  })
  const slashSelected = () => Math.min(slashIndex(), suggestions().length - 1)
  function moveSlash(step: number) {
    const n = suggestions().length
    if (n) setSlashIndex((slashSelected() + n + step) % n)
  }
  function acceptSlash(index: number, completeOnly = false) {
    const m = mention()
    if (m) {
      const item = suggestions()[index]
      if (!item?.mention) return
      const res = applyMention(current().state.draft, m, item.mention)
      editor.setText(res.text)
      editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(res.cursorIndex)
      current().state.draft = res.text
      setCursorIndex(res.cursorIndex)
      setSlashIndex(0)
      setSlashHidden(!res.keepOpen)
      return
    }
    if (!completeOnly && token() === '/redo' && !current().state.revertID) return submit('/redo')
    const item = suggestions()[index]
    if (!item) return
    const slash = '/' + item.name
    const exact = token() === slash
    if (completeOnly || (!exact && (!item.local || ['quit', 'close', 'clear', 'compact', 'restart', 'delete-session', 'remove-project'].includes(canonical(item.name))))) {
      fill((item.local ? slash : nativePrefix(current(), item.name)) + ' ')
    } else submit(slash)
  }
  const rows = createMemo((): Row[] => {
    const q = query(), tab = current(), type = menu()
    switch (type) {
      case 'commands': case 'shortcuts': {
        const shortcuts = type === 'shortcuts'
        const local: Row[] = actions.filter(a => available(a) && (!shortcuts || a.keys.length) &&
          matches(q, '/'+a.name, a.title, a.group, ...a.keys, ...Object.keys(commandAliases()).filter(k => commandAliases()[k] === a.name).map(k => '/' + k)))
          .map(a => ({ title: a.title, hint: shortcuts ? a.keys.join(' / ') : a.keys[0] || '', group: a.group,
            run: () => { dismiss(); a.run('') } }))
        if (!shortcuts) {
          const remote = backendRows(tab, q)
          if (q) {
            const prefix = (r: Row) => r.title.slice(1).toLowerCase().startsWith(q.replace(/^[/\$]/, '').toLowerCase())
            return [...remote.filter(prefix), ...local, ...remote.filter(r => !prefix(r))]
          }
          return [...local, ...remote]
        }
        const extra: Row[] = [
          { title: '新建会话或项目', hint: '会话或项目中按 ctrl+n', group: '会话', run: () => history() },
          { title: '删除会话或移除项目', hint: '相应列表中按 delete', group: '会话', run: () => history() },
          { title: '显示全部目录', hint: '项目列表中按 tab', group: '会话', run: () => { browse(); setShowAll(true) } },
          { title: '隐藏或恢复项目', hint: '项目列表中按 ctrl+d', group: '会话', run: () => browse() },
          { title: '按序号切换标签', hint: 'ctrl+x 1…0 / alt+1…0', group: '标签页', run: () => show('tabs') },
          { title: '输入历史', hint: '↑ / ↓', group: '输入', run: () => { dismiss(); recall(-1) } },
          { title: '插入换行', hint: 'shift+enter / ctrl+j', group: '输入', run: () => { dismiss(); editor.insertText('\n') } },
          { title: '切换项目范围', hint: '会话列表中按 tab', group: '会话', run: () => history() },
          { title: '筛选 Harness', hint: '会话或项目中按 shift+tab', group: '会话', run: () => { history(); chooseSource() } },
        ]
        return [...local, ...extra.filter(r => matches(q, r.title, r.hint))]
      }
      case 'plugins': {
        const groups = Object.entries(tab.state.panels).filter(([name]) => name !== 'Commands' && name !== 'Skills')
        return [...backendRows(tab, q), ...groups.flatMap(([group, items]) => items.filter(item => matches(q, group, item))
          .map(title => ({ group, title, hint: '', run: dismiss })))]
      }
      case 'mcp': {
        const report = mcpReport()
        const result: Row[] = report.items.filter(item => matches(q, item.name, item.status, item.detail ?? '')).map(item => ({
          title: item.name,
          hint: item.detail ? `${item.status} · ${item.detail}` : item.status,
          run: () => refreshMcp(true),
        }))
        if (!result.length && !mcpLoading()) {
          result.push({ title: report.error || report.note || '暂无 MCP 服务器', hint: 'Enter 刷新', run: () => refreshMcp(true) })
        }
        return result
      }
      case 'rename': {
        const next = oneLine(q)
        return [{
          title: next ? `重命名为：${next}` : '输入新的会话名称',
          hint: `${labels[tab.harness]} · Enter 确认`,
          run: () => {
            if (!next) return notify('会话名称不能为空')
            dismiss()
            void performRename(tab, next)
          },
        }]
      }
      case 'usage': case 'credits': {
        const report = quota().snapshot()
        const result: Row[] = report.limits.map(w => ({
          title: `${w.group} · ${w.window}`, hint: `${w.remaining}%${w.reset ? `   ${localTime(w.reset)} 重置` : ''}`,
          run: refreshQuota,
        }))
        if (report.note) result.push({ title: report.note, hint: '', run: refreshQuota })
        return result.filter(r => matches(q, r.title, r.hint))
      }
      case 'status': {
        const s = tab.state
        return [['Harness', labels[tab.harness]], ['项目', short(tab.cwd)], ['会话 ID', s.id], ['模型', s.model], ['Agent', s.mode],
          ['思考强度', s.effort], ['上下文', s.usage], ['状态', s.phase || '就绪'], ['后端命令', String(s.commands.length)]]
          .filter(([title, hint]) => hint && matches(q, title, hint)).map(([title, hint]) => ({ title, hint, run: () => { dismiss(); clipboard(hint) } }))
      }
      case 'find': case 'timeline': case 'prompts': case 'undo': {
        const words = q.trim().toLowerCase().split(/\s+/)
        return searchIndex().filter(hit => words.every(word => hit.lower.includes(word))).map(({ i, text, lower, hint }) => {
          const start = Math.max(0, lower.indexOf(words[0]) - 10)
          return { title: (start ? '…' : '') + text.slice(start, start + 130), hint, message: i, run: () => {
            if (type === 'undo') return rewind(i)
            dismiss()
            if (type === 'prompts') editor.insertText(tab.state.messages[i].text)
            else { reveal(i); notify('Alt+← 返回原位置 · Ctrl+Alt+G 到最新消息') }
          } }
        })
      }
      case 'folder': {
        const raw = q.trim()
        const items: Row[] = []
        const cwd = raw ? expand(tab.cwd, raw) : ''
        if (raw) {
          items.push({
            title: directory(cwd) ? '添加现有目录' : '创建项目目录',
            hint: short(cwd),
            run: () => void perform(() => addProject(cwd)),
          })
        }
        for (const c of folderCompletions(tab.cwd, raw)) {
          items.push({
            title: `${c.name}/`,
            hint: raw && c.cwd === cwd ? 'Tab 进入子目录' : short(c.cwd),
            fill: c.fill,
            run: () => void perform(() => addProject(c.cwd)),
          })
        }
        return items
      }
      case 'harness': return harnesses.filter(h => matches(q, h)).map(h => ({ title: labels[h],
        hint: (h === tab.harness && !newProject() ? '当前  ·  ' : '') + short(newProject() || tab.cwd), run: () => switchHarness(h) }))
      case 'source': return sources.filter(h => matches(q, h, sourceLabel(h))).map(h => ({
        title: sourceLabel(h), hint: h === source() ? '当前筛选' : '', run: () => restoreSearch(h),
      }))
      case 'tabs': return tabs().map((t, i) => ({ title: `${i+1}  ${labels[t.harness]}  ${t.state.title}`, hint: short(t.cwd), run: () => focus(t) }))
        .filter(r => matches(q, r.title, r.hint))
      case 'project': {
        const paths = projectList()
        const result: Row[] = []
        for (const p of paths) {
          const muted = hidden().has(p.key)
          const removed = library().removed.includes(p.cwd)
          if (!showAll() && (removed || muted || !p.exists || (!p.count && p.cwd !== tab.cwd && !library().projects.includes(p.cwd)))) continue
          if (!matches(q, p.cwd, short(p.cwd))) continue
          const tag = removed ? '已移除' : !p.exists ? '目录失效' : muted ? '已隐藏' : p.cwd === tab.cwd ? '当前' : ''
          result.push({ title: `${p.name}  ·  ${p.count}${tag ? '  ·  ' + tag : ''}`, hint: short(p.cwd),
            cwd: p.cwd, projectKey: p.exists ? p.key : undefined, run: () => history(p.cwd, '', source()) })
        }
        const target = expand(tab.cwd, q.trim())
        if (q.trim() && !paths.some(p => p.cwd === target) && directory(target)) {
          result.unshift({ title: '在此目录新建', hint: short(target), run: () => chooseHarness(target) })
        }
        return result
      }
      case 'session': {
        const result: Row[] = projectRows(entries(), q, scope()).map(e => ({
          entry: e,
          title: source() === 'all' ? `${labels[e.harness]}  ·  ${e.title}` : e.title,
          get hint() { return `${short(e.cwd)}   ${dateFormat.format(e.updated)}` }, run: () => load(e),
        }))
        if (scope() && !q && directory(scope())) result.push({ title: '＋ 新建会话', hint: short(scope()), run: newInProject })
        return result
      }
      case 'mode': case 'model': case 'effort': return choices().filter(v => matches(q, v.id, v.name)).map(v => ({
          title: (tab.state[type] === v.id ? '● ' : '') + v.name, hint: v.id === v.name ? '' : v.id, run: () => { dismiss(); void selectSetting(tab, type, v.id) },
      }))
      default: return []
    }
  })
  const capacity = () => Math.min(10, Math.max(2, size().height - 6))
  const selected = () => Math.min(index(), rows().length - 1)
  function move(n: number) {
    const count = rows().length
    if (count) setIndex((selected() + count + n % count) % count)
  }
  useKeyboard(key => {
    const k = key.name
    const previousEscape = lastEscape
    lastEscape = undefined
    const previousStopEscape = lastStopEscape
    lastStopEscape = undefined
    const chord = [key.super && 'super', key.ctrl && 'ctrl', (key.meta || key.option) && 'alt', key.shift && 'shift', k].filter(Boolean).join('+')
    if (busy()) { /* Wait for the native operation to finish. */ }
    else if (chord === 'ctrl+q') renderer.destroy()
    else if (confirm()) {
      const dlg = confirm()!
      if (dlg.choices?.length) {
        const cur = dlg.index ?? 0
        if (k === 'up' || k === 'k') setConfirm({ ...dlg, index: (cur - 1 + dlg.choices.length) % dlg.choices.length })
        else if (k === 'down' || k === 'j') setConfirm({ ...dlg, index: (cur + 1) % dlg.choices.length })
        else if (/^[1-9]$/.test(k) && Number(k) <= dlg.choices.length) setConfirm({ ...dlg, index: Number(k) - 1 })
        else if (chord === 'return') void perform(dlg.choices[cur].run)
        else if (k === 'escape' || chord === 'ctrl+c') setConfirm(undefined)
      } else {
        if (chord === 'return' && dlg.run) void perform(dlg.run)
        else if (k === 'escape' || chord === 'ctrl+c') setConfirm(undefined)
      }
    }
    else if (preview()) setPreview(undefined)
    else if (menu()) {
      if (menu() === 'source' && (k === 'escape' || chord === 'shift+tab')) restoreSearch()
      else if (k === 'escape' || key.ctrl && k === 'c') dismiss()
      else if (chord === 'ctrl+n' && menu() === 'session') newInProject()
      else if (chord === 'ctrl+n' && menu() === 'project') show('folder', query())
      else if ((chord === 'delete' || chord === 'ctrl+d') && menu() === 'session') {
        const entry = rows()[selected()]?.entry
        if (entry) removeSession(entry)
      }
      else if (chord === 'delete' && menu() === 'project') {
        const cwd = rows()[selected()]?.cwd
        if (cwd) removeProject(cwd)
      }
      else if (chord === 'tab' && menu() === 'find') { setFullText(!fullText()); setIndex(0) }
      else if (chord === 'ctrl+u' && (menu() === 'find' || menu() === 'timeline')) rewind(rows()[selected()]?.message ?? -1)
      else if ((chord === 'ctrl+e' || chord === 'ctrl+r') && (menu() === 'find' || menu() === 'timeline')) fromPrompt(chord === 'ctrl+e')
      else if (k === 'down' || key.ctrl && k === 'n') move(1)
      else if (k === 'up' || key.ctrl && k === 'p') move(-1)
      else if (k === 'pageup' || k === 'pagedown') move((k === 'pageup' ? -1 : 1) * capacity())
      else if (chord === 'shift+tab' && (menu() === 'session' || menu() === 'project')) chooseSource()
      else if (chord === 'tab' && menu() === 'project') { setShowAll(v => !v); setIndex(0) }
      else if (chord === 'ctrl+d' && menu() === 'project') void toggleProject()
      else if (chord === 'tab' && menu() === 'session') { setScope(scope() ? '' : scopedProject); setIndex(0) }
      else if (chord === 'tab' && menu() === 'folder') {
        const next = completeFolderInput(query(), folderCompletions(current().cwd, query()), rows()[selected()]?.fill)
        if (next) { setQuery(next); setIndex(0) }
      }
      else if (k === 'return' && (menu() === 'usage' || menu() === 'credits')) refreshQuota()
      else if (k === 'return' && menu() === 'mcp') refreshMcp(true)
      else if (k === 'return') rows()[selected()]?.run()
      else return
    } else if (completing() && chord === 'escape') setSlashHidden(true)
    else if (suggestions().length && chord === 'down') moveSlash(1)
    else if (suggestions().length && chord === 'up') moveSlash(-1)
    else if (suggestions().length && chord === 'tab') acceptSlash(slashSelected(), true)
    else if (suggestions().length && chord === 'return') acceptSlash(slashSelected())
    else if (chord === 'ctrl+x') {
      clearTimeout(leaderTimer); setLeader(!leader())
      leaderTimer = setTimeout(() => setLeader(false), 1800)
    } else if (leader()) {
      clearTimeout(leaderTimer); setLeader(false)
      if (/^\d$/.test(chord)) { const t = tabs()[(Number(k) || 10) - 1]; if (t) focus(t) }
      else bindings.get('ctrl+x ' + chord)?.run('')
    } else if (/^(alt|ctrl)\+\d$/.test(chord)) { const t = tabs()[(Number(k) || 10) - 1]; if (t) focus(t) }
    else if (chord === 'escape' || chord === 'ctrl+c') {
      if (renderer.hasSelection) renderer.clearSelection()
      else if (chord === 'escape' && current().btw.question) current().dismissSide()
      else if (current().state.phase) {
        const tab = current()
        if (chord === 'escape' && !tab.state.phaseHint.includes('正在取消')) {
          const time = performance.now()
          if (previousStopEscape?.tab === tab && time - previousStopEscape.time < 1500) {
            clearTimeout(timer); setNotice('')
            tab.stop()
          } else {
            lastStopEscape = { tab, time }
            notify('再按一次 Esc 停止当前任务')
          }
        } else {
          clearTimeout(timer); setNotice('')
          if (tab.state.phaseHint.includes('正在取消') && tab.hasBackgroundTasks) {
            setConfirm({
              title: '强制断开可能终止正在运行的后台任务',
              detail: `${labels[tab.harness]} · ${tab.state.title}`,
              index: 0,
              choices: [
                { label: '仅断开会话（尽量保留后台进程）', hint: '不强杀整个进程组，随后重新加载历史', run: async () => { tab.stop(true) } },
                { label: '强制断开并终止整个进程组', danger: true, hint: '会终止该会话派生的后台任务', run: async () => { tab.stop(false) } },
              ],
            })
          } else tab.stop()
        }
      }
      else if (key.ctrl) {
        if (editor.plainText || current().state.images.length) clearDraft()
        else requestExit('Ctrl+C')
      }
      else if (!editor.plainText && !current().state.images.length && !current().state.attaching) {
        const time = performance.now()
        if (previousEscape?.tab === current() && time - previousEscape.time < 550) undo('')
        else lastEscape = { tab: current(), time }
      }
    } else if (chord === 'ctrl+d') {
      if (!editor.plainText && !current().state.images.length && !current().state.attaching) requestExit('Ctrl+D')
      else return
    } else if (chord === 'tab' && editor && !editor.isDestroyed && !editor.focused) {
      editor.focus()
    } else if (chord === 'backspace' && !editor.plainText && current().state.images.length) current().state.images.pop()
    else if (chord === 'up' && (!editor.plainText || promptHistory.has(current()))) recall(-1)
    else if (chord === 'down' && promptHistory.has(current())) recall(1)
    else if (chord === 'home' && !editor.plainText) reveal(0)
    else if (chord === 'end' && !editor.plainText) reveal('bottom')
    else if (chord === 'alt+m' && current().harness === 'agy') steerNow()
    else if (bindings.has(chord)) bindings.get(chord)!.run('')
    else {
      if (editor && !editor.isDestroyed && !editor.focused && !key.ctrl && !key.meta && key.sequence && key.sequence.length === 1 && key.sequence >= ' ') {
        editor.focus()
        editor.insertText(key.sequence)
        promptHistory.delete(current())
        key.preventDefault(); key.stopPropagation()
        return
      }
      if (!key.ctrl && !key.meta) promptHistory.delete(current())
      return
    }
    key.preventDefault(); key.stopPropagation()
  })

  // One clock for the status line, /btw spinner, and all running tabs, including background tabs.
  const generating = createMemo(() => tabs().some(tab => tab.state.phase === '生成中' || tab.btw.pending))
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (!generating()) return
    setNow(Date.now())
    const clock = setInterval(() => setNow(Date.now()), 100)
    onCleanup(() => clearInterval(clock))
  })
  const spinner = () => '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor(now() / 100) % 10]
  const tabMark = (tab: Session) => tab.state.phase === '生成中' ? spinner() : (tab.state.phase || tab.state.backgroundTasks > 0) ? '◌' : tab.state.unread ? '●' : '·'
  const footerStatusWidth = () => {
    const w = size().width
    const usageCols = w >= 72 && current().state.usage ? Bun.stringWidth(current().state.usage) + 2 : 0
    const hintCols = Bun.stringWidth(hints()) + 2
    return Math.max(8, w - 4 - usageCols - hintCols - 3)
  }
  const generationStatus = () => {
    const s = current().state
    const elapsed = s.generationStartedAt ? formatDuration(now() - s.generationStartedAt) || '0.0s' : ''
    const stop = s.phaseHint.includes('Esc') || notice() || leader() || current().btw.question ? '' : '双击 esc 停止'
    return formatGenerationStatus({
      spinner: spinner(), label: s.phaseHint || s.phase, elapsed, stop, maxWidth: footerStatusWidth(),
    })
  }
  const nTabs = () => Math.max(1, Math.floor((size().width - 6) / 28))
  const from = () => Math.max(0, tabs().indexOf(current()) - nTabs() + 1)
  const visibleTabs = () => tabs().slice(from(), from() + nTabs())
  const hints = () => {
    if (leader()) return 'ctrl+x   l 会话   m 模型   a Agent   h Harness   n 新建   w 关闭   r 恢复   q 退出'
    if (suggestions().length) return '↑↓ 选择   tab 补全   enter 确认   esc 收起'
    if (current().state.attaching) return '正在读取剪贴板或图片…'
    if (current().state.images.length) return '点击图片放大   × 移除   ctrl+v 添加'
    if (size().width < 48) return 'ctrl+p 命令   ctrl+c 退出'
    if (size().width < 88) return 'ctrl+p 命令   f1 快捷键   ctrl+c 退出'
    return 'ctrl+p 命令   ctrl+v 粘贴   f1 快捷键   ctrl+c 退出'
  }
  const catalogStatus = () => {
    revision()
    if (menu() === 'usage' || menu() === 'credits') {
      const report = quota().snapshot()
      const status = report.loading ? '正在读取…' : report.error || (report.updated ? `更新于 ${localTime(report.updated)}` : '')
      return `${status}   Enter 刷新   Esc 返回`
    }
    if (menu() === 'undo') return rows().length ? '↑↓ 选择   Enter 查看回退范围   Esc 取消   只撤回对话，保留文件' : '没有匹配的提问'
    if (menu() === 'find' || menu() === 'timeline') {
      const count = rows().length
      return `${count ? `${selected()+1}/${count}` : '无匹配'}${menu() === 'find' ? fullText() ? '  Tab 只看提问' : '  Tab 全文' : ''}  Enter 定位  Ctrl+E 复用  Ctrl+U 回退${current().harness === 'agy' ? '' : '  Ctrl+R 分支'}`
    }
    if (menu() === 'folder') return 'Tab 补全目录  ↑↓ 选择  Enter 添加或创建  ·  ' + short(current().cwd)
    if (menu() === 'rename') return 'Enter 保存新名称   Esc 取消'
    if (menu() === 'mcp') {
      const report = mcpReport()
      const status = mcpLoading() ? '正在读取 MCP 状态…' : report.error || report.note || ''
      return `${status}${status ? '   ' : ''}Enter 刷新   Esc 返回`
    }
    if (menu() === 'plugins' || menu() === 'commands') return current().state.commandStatus || (!rows().length ? '没有匹配项' : '')
    if (menu() !== 'session' && menu() !== 'project') return ''
    const active = activeCatalogs()
    const sync = active.some(c => c.loading) ? '同步中…' : active.map(c => c.error).filter(Boolean).join(' · ')
    const project = menu() === 'session' ? `  Ctrl+N 新建  Del 删除  tab ${scope() ? short(scope()) : '全部项目'}`
      : `  Ctrl+N 新建  Del 移除/恢复  Tab ${showAll() ? '常用' : '全部'}  Ctrl+D 隐藏`
    const status = sync || (!rows().length ? '没有匹配项' : '')
    return `${sourceLabel(source())}  shift+tab 筛选${status ? '  ' + status : ''}${project}`
  }
  return <box width="100%" height="100%" backgroundColor={bg} onMouseUp={() => queueMicrotask(() => { if (!renderer.hasSelection) refocusEditor() })}>
    <box flexDirection="row" backgroundColor={bg} height={1} gap={1} paddingX={1} flexShrink={0} onMouseScroll={e => next(e.scroll?.direction === 'up' ? -1 : 1)}>
      <For each={visibleTabs()}>{t => {
        const active = () => t === current()
        const count = () => Math.max(1, visibleTabs().length)
        const tabWidth = () => Math.min(34, Math.max(14, Math.floor((size().width - 6 - count()) / count())))
        return <box onMouseDown={e => { e.preventDefault(); focus(t) }} width={tabWidth()}
          height={1} overflow="hidden" flexDirection="row" backgroundColor={active() ? '#243242' : panel}>
          <text selectable={false} fg={accent[t.harness]} flexShrink={0} wrapMode="none">{`${active() ? '▎' : ' '}${tabs().indexOf(t) + 1} ${labels[t.harness]} ${tabMark(t)} `}</text>
          <text selectable={false} fg={active() ? fg : dim} flexGrow={1} flexShrink={1} wrapMode="none" truncate>{t.state.title === '新会话' ? basename(t.cwd) || '/' : t.state.title}</text>
          <text selectable={false} fg={active() ? dim : '#5a6370'} flexShrink={0} wrapMode="none"
            onMouseDown={e => { e.preventDefault(); e.stopPropagation(); renderer.clearSelection(); close(false, t) }}>{' × '}</text>
        </box>
      }}</For>
      <text selectable={false} fg={mint} flexShrink={0} wrapMode="none" onMouseDown={e => { e.preventDefault(); e.stopPropagation(); chooseHarness(current().cwd) }}>{' ＋ '}</text>
    </box>
    <box flexDirection="row" flexGrow={1} flexBasis={0} minHeight={0}>
      <Show when={current()} keyed>{tab => <Conversation tab={tab} focused={!menu() && !preview()} submit={submit} preview={setPreview}
        suggestions={suggestions()} selected={slashSelected()} accept={acceptSlash} move={moveSlash}
        completionStatus={completing() ? (mention() ? (workspaceLoading() ? '正在索引工作区文件…' : '') : tab.state.commandStatus) : ''}
        choose={() => chooseHarness()} history={() => history()} project={() => browse()} copySide={() => clipboard(tab.btw.answer)}
        onCursor={setCursorIndex} spinner={spinner()}
        bind={(e, s, jump) => { editor = e; scroll = s; reveal = jump }} />}</Show>
      <Show when={wideSidebar() && current()} keyed>{tab =>
        <box width={sidebarWidth()} flexShrink={0} backgroundColor={panel}>
          {tab.harness === 'opencode'
            ? <OpenCodeSidebar tab={tab} sessions={() => history()} quota={quotas.source(tab)} />
            : <Sidebar tab={tab} width={sidebarWidth()} sessions={() => history()} quota={quotas.source(tab)} usage={() => usage()} refreshQuota={() => void quotas.source(tab).refresh(tab.cwd, 'manual', tab.state.id)} />}
          <ProjectFooter cwd={tab.cwd} width={sidebarWidth()} project={() => browse()} />
        </box>
      }</Show>
    </box>
    <box height={1} marginBottom={1} paddingX={2} gap={2} flexDirection="row" overflow="hidden">
      <Show when={leader() || notice()} fallback={
        <>
          <Show when={current().state.phase === '生成中'}>
            <text fg={gold} flexShrink={0} wrapMode="none">{generationStatus()}</text>
          </Show>
          <Show when={current().state.phase !== '生成中' && current().state.backgroundTasks > 0}>
            <text fg={gold} flexShrink={0} wrapMode="none">{`◌ 后台任务 (${current().state.backgroundTasks})`}</text>
          </Show>
          <Show when={current().state.phase !== '生成中' && size().width >= 48}>
            <text fg={dim} flexShrink={1} wrapMode="none" truncate onMouseDown={() => browse()}>{short(current().cwd)}</text>
          </Show>
          <Show when={size().width >= 72 && current().state.usage}>
            <text fg={dim} flexShrink={0} wrapMode="none">{current().state.usage}</text>
          </Show>
          <box flexGrow={1} minWidth={1} />
          <text fg={dim} flexShrink={0} onMouseDown={() => show('commands')} wrapMode="none">{hints()}</text>
        </>
      }>
        <text fg={gold} flexGrow={1} flexShrink={1} onMouseDown={() => show('commands')} wrapMode="none" truncate>{leader() ? hints() : notice()}</text>
      </Show>
    </box>
    <Show when={menu()} keyed>{type =>
      <Palette placeholder={type === 'session' ? `搜索会话 · ${scope() ? short(scope()) : '全部项目'}` : type === 'find' && !fullText() ? '搜索我的提问' : type === 'usage' ? `${labels[current().harness]} · 账户剩余额度` : type === 'mcp' ? `${labels[current().harness]} · 搜索 MCP 服务器` : titles[type]}
        query={query()} input={v => { setQuery(v); setIndex(0) }} rows={rows()} selected={selected()} capacity={capacity()}
        move={move} footer={notice() || catalogStatus()} wide={['project','session','model','tabs','plugins','mcp','find','timeline','undo','folder','usage','rename'].includes(type)} />
    }</Show>
    <Show when={confirm() || busy()}>
      <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={19}
        onMouseDown={e => { e.preventDefault(); e.stopPropagation() }} />
      <box position="absolute" top={Math.max(0, Math.floor(size().height / 2) - (confirm()?.choices?.length ? 6 : 3))} zIndex={20}
        left={Math.max(0, Math.floor((size().width - 74) / 2))} width={Math.min(74, size().width)} backgroundColor={panel} paddingX={3} paddingY={1}
        onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}>
        <text fg={gold}>{confirm()?.title ?? '正在处理…'}</text>
        <text fg={fg} wrapMode="none" truncate>{confirm()?.detail ?? ''}</text>
        <Show when={confirm()?.choices?.length}>
          <box marginY={1} flexShrink={0}>
            <For each={confirm()!.choices!}>{(opt, i) => {
              const active = () => i() === (confirm()?.index ?? 0)
              return <box paddingX={1} backgroundColor={active() ? '#24354b' : panel}
                onMouseDown={e => { e.preventDefault(); e.stopPropagation(); renderer.clearSelection(); void perform(opt.run) }}>
                <text selectable={false} fg={opt.danger && active() ? red : active() ? fg : opt.danger ? gold : dim} wrapMode="none" truncate>{`${active() ? '▸ ' : '  '}${opt.label}`}</text>
                <Show when={opt.hint}><text selectable={false} fg={dim} wrapMode="none" truncate>{`    ${opt.hint}`}</text></Show>
              </box>
            }}</For>
          </box>
        </Show>
        <text fg={dim}>{confirm()?.choices?.length ? '↑↓ 选择    Enter 确认    Esc 取消' : confirm() ? 'Enter 确认    Esc 取消' : ''}</text>
      </box>
    </Show>
    <Show when={preview()} keyed>{image =>
      <box position="absolute" width="100%" height="100%" padding={1} backgroundColor={bg} zIndex={15}
        onMouseDown={e => { e.preventDefault(); setPreview(undefined) }}>
        <image source={image.bytes} fit="fit" width="100%" height={Math.max(1, size().height - 3)} />
        <text fg={fg} wrapMode="none">{`Esc 返回    ${image.width} × ${image.height}    ${image.name}`}</text>
      </box>
    }</Show>
  </box>
}
