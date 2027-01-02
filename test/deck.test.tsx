import { test, expect, spyOn } from 'bun:test'
import { testRender } from '@opentui/solid'
import { App } from '../src/app'
import { Catalog, parseEntry, projects, projectRows } from '../src/history'
import { messagePhotos, permission, Session } from '../src/session'
import * as openCode from '../src/opencode-api'
import * as manage from '../src/manage'
import { selectedPrompt } from '../src/agy-rewind'
import { OpenCodePanels } from '../src/opencode-panels'
import { agyReport, codexReport, Quota, tokpulseReport } from '../src/quota'
import { photo } from '../src/images'
import { harnesses, type Payload } from '../src/rpc'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

test('each Harness receives actual image bytes, including image-only prompts', async () => {
  for (const harness of harnesses) {
    const tab = new Session(harness, '/tmp')
    const calls: Payload[] = []
    const rpc = { call: async (method: string, params: Payload) => {
      calls.push({ method, ...params }); return { turn: { id: 'turn' } }
    }, close() {} }
    Object.assign(tab, { connected: true, rpc })
    const image = photo(Buffer.from(png, 'base64'))
    await tab.send('', [image])
    if (harness === 'codex') {
      expect(calls[0].method).toBe('turn/start')
      expect(calls[0].input).toEqual([{ type: 'image', url: 'data:image/png;base64,' + png }])
    } else {
      expect(calls[0].method).toBe('session/prompt')
      expect(calls[0].prompt).toEqual([{ type: 'image', mimeType: 'image/png', data: png }])
    }
    expect(tab.state.messages[0].images?.[0].width).toBe(1)
    tab.close()
  }
})

test('ACP replay merges images with their message and drains buffered text before a tool', () => {
  const tab = new Session('opencode', '/tmp')
  const push = (type: string, content: Payload) => tab.event('session/update', { update: {
    sessionUpdate: type + '_message_chunk', content, messageId: type,
  } })
  push('user', { type: 'text', text: '两张图' })
  for (let i = 0; i < 2; i++) push('user', { type: 'image', mimeType: 'image/png', data: png })
  for (const text of ['先', '看', '图']) push('agent', { type: 'text', text })
  tab.event('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read' } })
  expect(tab.state.messages.map(m => m.text)).toEqual(['两张图', '先看图', 'Read'])
  expect(tab.state.messages[0].images?.length).toBe(2)
  tab.close()
})

test('recent messages cannot duplicate ACP history or reappear after cancellation', async () => {
  const tab = new Session('opencode', '/tmp')
  tab.state.id = 'example'
  const result = Promise.withResolvers<Awaited<ReturnType<typeof openCode.recentMessages>>>()
  const preview = spyOn(openCode, 'recentMessages').mockResolvedValueOnce([{ kind: 'assistant', text: 'tail' }]).mockReturnValueOnce(result.promise)
  const connection = Promise.withResolvers<void>()
  Object.assign(tab, { connect: () => connection.promise })
  try {
    const first = tab.resume()
    await Promise.resolve()
    expect(tab.state.recent[0].text).toBe('tail')
    expect(tab.state.messages).toHaveLength(0)
    tab.state.draft = 'draft'
    tab.state.messages = [{ kind: 'user', text: 'first' }, { kind: 'assistant', text: 'tail' }]
    connection.resolve(); await first
    expect(tab.state.messages.map(m => m.text)).toEqual(['first', 'tail'])
    expect(tab.state.recent).toHaveLength(0)
    expect(tab.state.draft).toBe('draft')
    tab.state.messages = []
    const second = tab.resume()
    tab.stop()
    result.resolve([{ kind: 'assistant', text: 'late' }]); await second
    expect(preview.mock.calls[1][1].aborted).toBe(true)
    expect(tab.state.recent).toHaveLength(0)
  } finally { tab.close(); preview.mockRestore() }
})

test('replayed ACP pictures remain grouped and readable on demand', () => {
  const tab = new Session('opencode', '/tmp')
  Object.assign(tab, { replay: [] })
  for (const content of [{ type: 'text', text: '图片' }, ...Array(2).fill({ type: 'image', data: png })]) {
    tab.event('session/update', { update: { sessionUpdate: 'user_message_chunk', messageId: 'one', content } })
  }
  tab.state.messages = tab['replay']!
  expect(tab.state.messages).toHaveLength(1)
  const message = tab.state.messages[0]
  expect(messagePhotos(message)?.map(p => p.width)).toEqual([1, 1])
  expect(messagePhotos(message)?.[0]).toBe(messagePhotos(message)?.[0])
  tab.close()
})

test('history uses parent metadata, not agent names, to identify main sessions', () => {
  const root = { id: 'ses_root', location: { directory: '/tmp' }, title: 'Explorer 调试', time: { updated: 1700000000000 } }
  expect(parseEntry('opencode', root)).toMatchObject({ title: root.title, updated: root.time.updated, cwd: '/tmp' })
  expect(parseEntry('opencode', { ...root, title: '普通标题', parentID: 'ses_parent' })).toBeUndefined()
  expect(parseEntry('opencode', { ...root, id: 'ses_mc_bg_123' })).toBeUndefined()
  expect(parseEntry('codex', { id: 'a', cwd: '/tmp', parentThreadId: 'b' })).toBeUndefined()
  expect(parseEntry('codex', { id: 'a', cwd: '/tmp', forkedFromId: 'b' })?.id).toBe('a')
  expect(parseEntry('agy', { sessionId: 'a', cwd: '/tmp', parentSessionId: 'b' })).toBeUndefined()
})

test('slash menu filters as you type, accepts a selection and preserves literal paths', async () => {
  const load = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="opencode" />, { width: 92, height: 28, kittyKeyboard: true, exitOnCtrlC: false })
  const k = ui.mockInput
  const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    await frame()
    await k.typeText('/')
    expect(await frame()).toMatch(/\/bottom +跳到末尾/)
    await k.typeText('ses')
    const rows = (await frame()).split('\n')
    const first = rows.find(line => line.includes('│ /session '))!
    const second = rows.find(line => line.includes('/sessions-codex '))!
    expect(first.indexOf('切换会话')).toBeGreaterThan(0)
    expect(second.indexOf('搜索 Codex')).toBe(first.indexOf('切换会话'))
    k.pressKey('ARROW_DOWN'); k.pressTab()
    await k.typeText('abc')
    expect(await frame()).toContain('/sessions-codex abc')
    k.pressKey('c', { ctrl: true }); await k.typeText('/har')
    k.pressKey('ESCAPE')
    expect(await frame()).not.toMatch(/\/harness +切换 Harness/)
    expect(await frame()).toContain('│  /har')
    await k.typeText('n'); k.pressEnter()
    expect(await frame()).toContain('选择 Harness')
    k.pressKey('ESCAPE'); await k.typeText('/tmp/path')
    expect(await frame()).not.toContain('tab 补全')
    expect(send).not.toHaveBeenCalled()
  } finally { ui.renderer.destroy(); load.mockRestore(); send.mockRestore() }
})

test('OpenCode panel clicks preserve typing and switching Harness cancels the panel subscription', async () => {
  const load = spyOn(OpenCodePanels.prototype, 'load').mockResolvedValue({ MCP: { lines: [{ label: 'local-mcp' }] } })
  const ui = await testRender(() => <App cwd={process.cwd()} harness="opencode" />, { width: 118, height: 32, useMouse: true })
  try {
    await ui.renderOnce()
    const lines = ui.captureCharFrame().split('\n')
    const y = lines.findIndex(line => line.includes('▼ MCP'))
    expect(lines[y + 1]).toContain('local-mcp')
    await ui.mockMouse.click(lines[y].indexOf('▼ MCP') + 1, y)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain('local-mcp')
    await ui.mockInput.typeText('/harness agy')
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('1 AGY')
    expect(ui.captureCharFrame()).not.toContain('MCP')
    expect(load.mock.calls[0][1].aborted).toBe(true)
  } finally { ui.renderer.destroy(); load.mockRestore() }
})

test('account windows distinguish used percent, remaining fraction and missing limits', () => {
  const reset = '2026-12-13T13:48:53Z'
  const primary = { usedPercent: 12, windowDurationMins: 10080, resetsAt: Date.parse(reset) / 1000 }
  const rateLimits = { primary, secondary: null }
  expect(codexReport({ rateLimits, rateLimitsByLimitId: { codex: rateLimits } }).limits).toEqual([
    { group: 'Codex', window: '7d', remaining: 88, reset: Date.parse(reset) },
  ])
  expect(codexReport({ rateLimits: { primary: { ...primary, usedPercent: 100 } } }).limits[0].remaining).toBe(0)
  expect(agyReport({ groups: [{ name: 'Gemini', buckets: [
    { window: 'weekly', remaining_fraction: 0.0167, reset_time: reset }, { window: '5h', remaining_fraction: 0 },
    { window: 'unknown' },
  ] }] }).limits).toEqual([
    { group: 'Gemini', window: '7d', remaining: 2, reset: Date.parse(reset) },
    { group: 'Gemini', window: '5h', remaining: 0, reset: undefined },
  ])
})

test('Codex pushes win over a slow account read without losing other windows or buckets', async () => {
  const read = Promise.withResolvers<ReturnType<typeof codexReport>>()
  const quota = new Quota('codex', () => read.promise)
  const tab = new Session('codex', '/tmp')
  tab.onRateLimits = limits => quota.rateLimits(limits)
  const pending = quota.refresh(tab.cwd)
  tab.event('account/rateLimits/updated', { rateLimits: {
    limitId: 'codex', primary: { usedPercent: 27, resetsAt: null, windowDurationMins: null }, secondary: null,
  } })
  expect(quota.snapshot().limits[0].remaining).toBe(73)
  read.resolve(codexReport({ rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: 500 }, secondary: { usedPercent: 15, windowDurationMins: 10080 } },
    extra: { primary: { usedPercent: 5, windowDurationMins: 1440 } },
  } }))
  await pending
  expect(quota.snapshot().limits.map(l => [l.window, l.remaining, l.reset])).toEqual([
    ['5h', 73, 500000], ['7d', 85, undefined], ['1d', 95, undefined],
  ])
  tab.event('account/rateLimits/updated', { rateLimits: { limitId: 'extra', primary: { usedPercent: 100 } } })
  expect(quota.snapshot().limits.map(l => l.remaining)).toEqual([73, 85, 0])
  quota.close()
})

test('AGY coalesces concurrent reads and runs one trailing refresh for a burst of steps', async () => {
  const start = Date.now()
  const clock = spyOn(Date, 'now').mockReturnValue(start)
  const trailing = Promise.withResolvers<void>()
  const calls: string[] = []
  const quota = new Quota('agy', async (_, cwd) => {
    calls.push(cwd)
    if (calls.length === 2) trailing.resolve()
    return { limits: [{ group: 'Gemini', window: '5h', remaining: 85 }] }
  })
  try {
    await Promise.all([quota.refresh('/a'), quota.refresh('/b', 'manual')])
    clock.mockReturnValue(start + 29999)
    await quota.refresh('/b', 'turn')
    await quota.refresh('/c', 'turn')
    expect(calls).toEqual(['/a'])
    expect(quota.snapshot().limits[0].remaining).toBe(85)
    clock.mockReturnValue(start + 30001)
    await trailing.promise
    await Promise.resolve() // publish the completed read before starting a manual one
    expect(quota.snapshot().updated).toBe(start + 30001)
    expect(calls).toEqual(['/a', '/c'])
    await quota.refresh('/c', 'manual')
    expect(calls).toEqual(['/a', '/c', '/c'])
  } finally { quota.close(); clock.mockRestore() }
})

test('background tabs refresh on live tool completion and turn end, not replay or repeated status', async () => {
  const background = new Session('agy', '/tmp')
  const tabs = [new Session('codex', '/tmp'), background]
  const refresh = spyOn(Quota.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="codex" workspace={{ tabs, active: 0, sidebar: false }} />,
    { width: 84, height: 24 })
  const tool = (toolCallId: string) => background.event('session/update', {
    update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' },
  })
  try {
    await ui.renderOnce()
    background.state.phase = '连接中'
    tool('history')
    background.state.phase = '生成中'
    tool('live'); tool('live')
    expect(refresh).toHaveBeenCalledTimes(1)
    background.state.phase = ''
    expect(refresh.mock.calls.map(call => call[1])).toEqual(['turn', 'turn'])
  } finally { ui.renderer.destroy(); refresh.mockRestore() }
  expect(background.onQuotaStep).toBeUndefined()
})

test('OpenCode snapshots retain provider age, reject stale or foreign pushes and handle manual refresh during a poll', async () => {
  const old = Date.now() - 70000
  const snapshot = (revision: number, percentRemaining: number, sourceScope = 'a') => ({
    serverId: 'service', revision, sourceScope,
    providers: [{ label: 'Provider', okAtMs: old, rows: [{ window: 'week', percentRemaining }] }],
  })
  const pending = Promise.withResolvers<void>()
  const calls: Payload[] = []
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path, input) => {
    if (path.startsWith('rpc/tokpulse-quota/')) throw Error('OpenCode: 404', { cause: 'rpc.unavailable' })
    calls.push({ path, ...input })
    if (calls.length === 2) await pending.promise
    return { output: { snapshot: snapshot(calls.length, 90) } }
  })
  const quota = new Quota('opencode')
  try {
    await quota.refresh('/tmp', 'open', 'session')
    expect(quota.snapshot().updated).toBe(old)
    const poll = quota.refresh('/tmp', 'poll', 'session')
    quota.changed(snapshot(5, 80))
    quota.changed(snapshot(7, 65, 'b'))
    quota.changed(snapshot(4, 85))
    await quota.refresh('/tmp', 'manual', 'session')
    pending.resolve()
    await poll
    expect(calls).toHaveLength(3)
    expect(calls[2].path).toContain('/refresh?')
    expect(calls[2].reason).toBe('manual')
    expect(calls[2].sessionID).toBe('session')
    expect(quota.snapshot().loading).toBe(false)
    expect(quota.snapshot().limits[0].remaining).toBe(80)
  } finally { quota.close(); api.mockRestore() }
})

test('OpenCode quota prefers tokpulse-quota RPC and maps accounts, windows, and loading state', async () => {
  const checkedAt = Date.now() - 10_000
  const calls: Payload[] = []
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path, input) => {
    calls.push({ path, ...input })
    return {
      output: {
        providers: [{
          id: 'openai', label: 'OpenAI', checkedAt,
          accounts: [
            {
              label: 'Personal', active: true, checkedAt,
              rows: [
                { label: '5h', value: '92% left', percentRemaining: 92, resetAt: checkedAt + 3600_000, summary: true },
                { label: 'Weekly', value: '82% left', percentRemaining: 82, resetAt: checkedAt + 86400_000, summary: true },
                { label: 'Plan', value: 'Plus' },
              ],
            },
            { label: 'Hidden', panelOnly: true, error: 'ignored', rows: [{ label: '5h', value: '10%', percentRemaining: 10 }] },
          ],
        }],
      },
    }
  })
  const quota = new Quota('opencode')
  try {
    await quota.refresh('/tmp', 'open', 'session')
    await quota.refresh('/tmp', 'manual', 'session')
    expect(calls).toHaveLength(2)
    expect(calls[0].path).toContain('rpc/tokpulse-quota/read?')
    expect(calls[0].refresh).toBe(false)
    expect(calls[1].refresh).toBe(true)
    const snap = quota.snapshot()
    expect(snap.loading).toBe(false)
    expect(snap.error).toBeUndefined()
    expect(snap.updated).toBe(checkedAt)
    expect(snap.plugin?.server).toBe('tokpulse-quota')
    expect(snap.limits.map(l => [l.group, l.window, l.remaining])).toEqual([
      ['OpenAI (Personal)', '5h', 92],
      ['OpenAI (Personal)', '7d', 82],
    ])
    const loadingSnap = tokpulseReport({ providers: [{ id: 'openai', label: 'OpenAI', loading: true, accounts: [] }] })
    expect(loadingSnap.loading).toBe(true)
    expect(loadingSnap.limits).toEqual([])
  } finally { quota.close(); api.mockRestore() }
})

test('quota commands work without a sidebar, never sending the slash text to a model', async () => {
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const requested: string[] = []
  const refresh = spyOn(Quota.prototype, 'refresh').mockImplementation(async function (this: Quota) { requested.push(this.source) })
  const ui = await testRender(() => <App cwd="/tmp" harness="codex" />, { width: 88, height: 26, kittyKeyboard: true })
  const k = ui.mockInput
  const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    await frame(); await k.typeText('/quota'); k.pressEnter()
    expect(await frame()).toContain('Codex · 账户剩余额度')
    k.pressKey('ESCAPE'); await k.typeText('/harness agy'); k.pressEnter(); await frame()
    await k.typeText('/usa'); expect(await frame()).toContain('/usage')
    k.pressEnter(); expect(await frame()).toContain('AGY · 账户剩余额度')
    k.pressEnter(); k.pressKey('ESCAPE'); await k.typeText('/credits'); k.pressEnter()
    expect(await frame()).toContain('AGY · G1 积分')
    k.pressKey('ESCAPE'); await k.typeText('/zzzzz'); k.pressEnter()
    expect(await frame()).toContain('未找到该命令')
    expect(requested).toEqual(['codex', 'agy', 'agy', 'credits'])
    expect(send).not.toHaveBeenCalled()
  } finally { ui.renderer.destroy(); refresh.mockRestore(); commands.mockRestore(); send.mockRestore() }
})

test('palette shows one action per line and runs the selected shortcut without losing drafts', async () => {
  const ui = await testRender(() => <App cwd={process.cwd()} harness="opencode" />, { width: 86, height: 24, kittyKeyboard: true })
  const key = ui.mockInput
  const leader = (name: string) => { key.pressKey('x', { ctrl: true }); key.pressKey(name) }
  try {
    await ui.renderOnce()
    await key.typeText('keep this')
    key.pressKey('p', { ctrl: true })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toMatch(/切换会话 +ctrl\+x l[^\n]*\n[^\n]*切换模型 +ctrl\+x m/)
    await key.typeText('new')
    key.pressEnter()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('2 OpenCode')
    leader('w')
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('keep this')
    key.pressKey('t', { ctrl: true, shift: true })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain('2 OpenCode')
    leader('r')
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('2 OpenCode')
    leader('1')
    key.pressKey('F1')
    await key.typeText('alt+j')
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('下一个标签页')
  } finally { ui.renderer.destroy() }
})

test('ACP command refresh replaces stale commands and stays local to a tab', () => {
  const tab = new Session('opencode', process.cwd())
  tab.state.id = 'active'
  const update = (sessionId: string, name: string) => tab.event('session/update', { sessionId, update: {
    sessionUpdate: 'available_commands_update', availableCommands: [{ name, description: 'Status' }],
  } })
  update('active', 'old')
  update('active', 'ctx-status')
  update('other', 'quota')
  expect(tab.state.commands.map(x => x.name)).toEqual(['ctx-status'])
  expect(tab.state.panels.Commands).toEqual(['/ctx-status'])
})

test('history filters stay independent of the active tab, query and project', async () => {
  const requested: string[] = []
  const refresh = spyOn(Catalog.prototype, 'refresh').mockImplementation(async function (this: Catalog) {
    requested.push(this.harness)
    this.entries = ['/tmp', '/'].map((cwd, i) => ({
      id: String(i), harness: this.harness, cwd, title: `match-${this.harness}-${i}`, updated: i,
    }))
    this.entries.push({ ...this.entries[0], id: 'other', title: 'unrelated' })
    this['changed']()
  })
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" />, { width: 94, height: 27, kittyKeyboard: true })
  const key = ui.mockInput
  const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    await frame()
    key.pressKey('s', { ctrl: true })
    await key.typeText('match')
    expect(await frame()).toContain('match-agy-0')
    expect(requested).toEqual(['agy'])
    key.pressKey('TAB', { shift: true })
    await key.typeText('codex')
    key.pressEnter()
    const local = await frame()
    expect(local).toContain('match-codex-0')
    expect(local).not.toMatch(/match-agy|match-codex-1|unrelated/)
    key.pressTab()
    expect(await frame()).toContain('match-codex-1')
    key.pressKey('TAB', { shift: true })
    await key.typeText('all')
    key.pressEnter()
    const all = await frame()
    for (const h of ['agy', 'codex', 'opencode']) expect(all).toContain(`match-${h}-1`)
    key.pressKey('ESCAPE')
    await key.typeText('/session codex match')
    key.pressEnter()
    const direct = await frame()
    expect(direct).toContain('match-codex-1')
    expect(direct).not.toMatch(/match-agy|match-opencode|unrelated/)
    key.pressKey('ESCAPE')
    key.pressKey('s', { ctrl: true })
    const reset = await frame()
    expect(reset).toContain('match-agy-0')
    expect(reset).not.toMatch(/match-codex|match-agy-1/)
  } finally { ui.renderer.destroy(); refresh.mockRestore() }
})

test('AGY encoded directories match native project paths without interpreting encoded separators', () => {
  const cwd = '/tmp/高级算法设计/作业 1'
  const agy = (cwd: string) => parseEntry('agy', { sessionId: 'a', cwd })!
  const rows = [agy(encodeURI(cwd)), parseEntry('opencode', { id: 'b', cwd })!]
  expect(projects(rows, [cwd])).toEqual([{ cwd, name: '作业 1', count: 2 }])
  expect(projectRows(rows, '高级算法', cwd)).toHaveLength(2)
  for (const name of ['%2E%2E', 'a%2Fb', '100%real', 'a%00b']) expect(agy('/tmp/' + name).cwd).toBe('/tmp/' + name)
  expect(parseEntry('codex', { id: 'c', cwd: '/tmp/a%20b' })?.cwd).toBe('/tmp/a%20b')
})

test('project picker keeps missing history accessible and excludes unrelated tabs', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const stateDir = mkdtempSync(join(tmpdir(), 'deck-state-'))
  const prevState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateDir
  const refresh = spyOn(Catalog.prototype, 'refresh').mockImplementation(async function (this: Catalog) {
    this.entries = [{ id: '1', cwd: '/tmp/deck-no-such-project', title: 'missing', harness: this.harness, updated: 0 }]
    this['changed']()
  })
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" />, { width: 94, height: 28, kittyKeyboard: true })
  const k = ui.mockInput
  const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    await frame(); k.pressKey('o', { ctrl: true })
    expect(await frame()).not.toContain('deck-no-such-project')
    k.pressTab()
    expect(await frame()).toContain('目录失效')
    k.pressTab({ shift: true }); await k.typeText('codex'); k.pressEnter()
    const other = await frame()
    expect(other).toContain('目录失效')
    expect(other).not.toContain('tmp  ·  0')
    k.pressEnter()
    expect(await frame()).toContain('missing')
  } finally {
    ui.renderer.destroy(); refresh.mockRestore()
    if (prevState == null) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('project scope distinguishes same basenames and combines both protocol timestamps', () => {
  const list = [
    parseEntry('codex', { id: '1', cwd: '/a/app', preview: 'build', updatedAt: 40 })!,
    parseEntry('opencode', { sessionId: '1', cwd: '/b/app', title: 'build', updatedAt: '1970-01-01T00:00:45Z' })!,
    parseEntry('agy', { sessionId: '2', cwd: '/a/app', title: 'build', updatedAt: '1970-01-01T00:00:41Z' })!,
  ]
  expect(projects(list, []).map(x => x.count)).toEqual([2, 1])
  expect(projectRows(list, 'build', '/a/app').map(x => x.harness)).toEqual(['agy','codex'])
  expect(projectRows(list, 'APP OpenCode')[0].cwd).toBe('/b/app')
})

test('find prefers questions, jumps across a long log and returns with the draft intact', async () => {
  const refresh = spyOn(Catalog.prototype, 'refresh').mockImplementation(async function (this: Catalog) {
    this.entries = [{ id: 'log', cwd: '/tmp', harness: this.harness, title: 'fixture', updated: 1 }]
    this['changed']()
  })
  const resume = spyOn(Session.prototype, 'resume').mockImplementation(async function (this: Session) {
    this.state.messages = [
      { kind: 'user', text: 'needle first question' },
      ...Array.from({ length: 200 }, (_, i) => ({ kind: 'info' as const, text: 'middle ' + i })),
      { kind: 'user', text: 'last question' }, { kind: 'assistant', text: 'needle latest answer' },
    ]
  })
  const ui = await testRender(() => <App cwd="/tmp" harness="codex" />, { width: 90, height: 26, kittyKeyboard: true })
  const k = ui.mockInput
  const frame = async () => { await ui.renderOnce(); await ui.renderer.idle(); await ui.renderOnce(); return ui.captureCharFrame() }
  const leader = (letter: string) => { k.pressKey('x', { ctrl: true }); k.pressKey(letter) }
  try {
    await frame(); leader('l'); k.pressEnter(); await frame(); await k.typeText('draft')
    leader('f'); await k.typeText('needle')
    expect(await frame()).toContain('1/1  Tab 全文')
    k.pressTab()
    expect(await frame()).toContain('1/2  Tab 只看提问')
    k.pressEnter()
    const first = await frame()
    expect(first).toContain('needle first question')
    expect(first).not.toContain('latest answer')
    leader('u')
    const back = await frame()
    expect(back).toContain('needle latest answer')
    expect(back).toContain('draft')
    leader('f'); k.pressKey('r', { ctrl: true })
    expect(await frame()).toContain('空白会话重写')
    k.pressKey('ESCAPE'); k.pressKey('e', { ctrl: true })
    expect(await frame()).toContain('draftlast question')
  } finally { ui.renderer.destroy(); resume.mockRestore(); refresh.mockRestore() }
})

test('double Esc and /rewind select a prompt, preserve drafts, and only revert after confirmation', async () => {
  const tab = new Session('codex', '/tmp')
  const resume = spyOn(tab, 'resume').mockResolvedValue(undefined)
  const send = spyOn(tab, 'send').mockResolvedValue(undefined)
  const calls: Payload[] = []
  const rpc = { close() {}, call: async (method: string, params: Payload) => {
    calls.push({ method, ...params }); return { data: [{ id: 'b' }] }
  } }
  Object.assign(tab, { connected: true, lastTurn: 'b', rpc })
  tab.state.id = 'fixture'
  tab.state.messages = [
    { kind: 'user', turnID: 'a', text: 'same question' }, { kind: 'assistant', text: 'retained' },
    { kind: 'user', turnID: 'b', previousTurn: 'a', text: 'same question', images: [photo(Buffer.from(png, 'base64'))] },
    { kind: 'assistant', text: 'gone' },
  ]
  const ui = await testRender(() => <App cwd="/tmp" harness="codex" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 96, height: 30, kittyKeyboard: true, exitOnCtrlC: false })
  const k = ui.mockInput
  const frame = async () => { await ui.renderOnce(); await ui.renderer.idle(); await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    await frame(); await k.typeText('draft'); k.pressKey('ESCAPE'); k.pressKey('ESCAPE')
    expect(await frame()).not.toContain('回退到哪条提问之前')
    expect(tab.state.draft).toBe('draft')
    k.pressKey('c', { ctrl: true }); k.pressKey('ESCAPE'); k.pressKey('ESCAPE')
    expect(await frame()).toContain('回退到哪条提问之前')
    k.pressKey('ARROW_DOWN'); k.pressEnter()
    expect(await frame()).toContain('共 2 条提问')
    k.pressKey('ESCAPE'); k.pressKey('ESCAPE'); await frame()
    expect(calls).toHaveLength(0)
    await k.typeText('/rewind'); k.pressEnter(); await frame(); k.pressEnter()
    expect(await frame()).toContain('共 1 条提问')
    k.pressEnter(); await frame()
    expect(calls.at(-1)).toEqual({ method: 'thread/revert', threadId: 'fixture', beforeTurnId: 'b' })
    expect(tab.state.messages.map(m => m.text)).toEqual(['same question', 'retained'])
    expect(tab.state.draft).toBe('same question')
    expect(tab.state.images).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  } finally { ui.renderer.destroy(); resume.mockRestore(); send.mockRestore() }
})

test('slow AGY rewind lets me edit and switch tabs without overwriting either draft', async () => {
  const tab = new Session('agy', '/tmp'), other = new Session('codex', '/tmp')
  tab.state.id = 'fixture'
  tab.state.messages = [{ kind: 'user', text: 'first' }, { kind: 'user', text: 'second' }]
  const resume = spyOn(tab, 'resume').mockResolvedValue(undefined)
  const finish = Promise.withResolvers<void>()
  const rewind = spyOn(tab, 'rewind').mockImplementation(async () => {
    tab.state.phase = '正在打开 AGY 回退菜单'
    await finish.promise
    tab.state.messages.pop(); tab.state.phase = ''
  })
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab, other], active: 0, sidebar: false }} />, { width: 96, height: 30, kittyKeyboard: true })
  const k = ui.mockInput
  try {
    await ui.renderOnce(); k.pressKey('ESCAPE'); k.pressKey('ESCAPE'); k.pressEnter(); k.pressEnter()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain('回退到哪条提问之前')
    expect(tab.state.draft).toBe('second')
    await k.typeText(' edited')
    k.pressKey('x', { ctrl: true }); k.pressKey('2'); await ui.renderOnce()
    await k.typeText('another draft')
    expect(other.state.draft).toBe('another draft')
    finish.resolve(); await ui.renderOnce()
    expect(tab.state.unread).toBe(true)
    expect(tab.state.draft).toBe('second edited')
    expect(other.state.draft).toBe('another draft')
  } finally { finish.resolve(); ui.renderer.destroy(); resume.mockRestore(); rewind.mockRestore() }
})

test('AGY only accepts an unambiguous selection in the chat-only native menu', () => {
  const menu = 'Rewind Conversation (chat only)\nWorkspace and artifact files are left untouched.\n\n> /usage\n    (now)\n\n  (current)\n\nKeyboard: ↑/↓ Navigate  enter Select  esc Cancel\n\n  accept-edits'
  expect(selectedPrompt(menu)?.text).toBe('/usage')
  expect(selectedPrompt(menu.replace('chat only', 'chat and files'))).toBeUndefined()
  expect(selectedPrompt(menu.replace('  (current)', '> (current)'))).toBeUndefined()
  expect(selectedPrompt(menu + '\n> composing prompt\n? for shortcuts')).toBeUndefined()
})

test('OpenCode chat-only undo uses native prompt IDs, skips staged messages and rejects file undo', async () => {
  const tab = new Session('opencode', '/tmp')
  tab.state.id = 'ses_fixture'
  const messages = ['msg_a', 'msg_b', 'msg_c'].map(id => ({ type: 'user', text: 'repeated', id }))
  tab.state.messages = messages.map(({ id, text }) => ({ kind: 'user', id, text }))
  Object.assign(tab, { connected: true, rpc: { close() {} } })
  const calls: Payload[] = []
  const boundary = spyOn(openCode, 'revertBoundary').mockResolvedValue(undefined)
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path, body) => {
    if (path.includes('/message?')) return { data: [...messages].reverse() }
    calls.push({ path, body }); return {}
  })
  try {
    await tab.rewind(2)
    boundary.mockResolvedValue({ messageID: 'msg_c' })
    await tab.rewind(1)
    expect(calls.map(c => c.body)).toEqual([{ messageID: 'msg_c', files: false }, { messageID: 'msg_b', files: false }])
    expect(tab.state.messages.map(m => m.id)).toEqual(['msg_a'])
    boundary.mockResolvedValue({ messageID: 'msg_b', snapshot: 'external' })
    expect(await tab.redo().catch(e => e.message)).toContain('包含文件')
    expect(calls).toHaveLength(2)
  } finally { tab.close(); api.mockRestore(); boundary.mockRestore() }
})

test('delete confirmation keeps its exact session even when the list refreshes', async () => {
  let catalog!: Catalog
  const refresh = spyOn(Catalog.prototype, 'refresh').mockImplementation(async function (this: Catalog) {
    catalog = this
    this.entries = ['one', 'two'].map((id, i) => ({ id, title: id, cwd: '/tmp', harness: this.harness, updated: i }))
    this['changed']()
  })
  const remove = spyOn(manage, 'deleteSession').mockResolvedValue(undefined)
  const forget = spyOn(Catalog.prototype, 'forget').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="codex" />, { width: 90, height: 26, kittyKeyboard: true })
  const k = ui.mockInput
  try {
    await ui.renderOnce(); k.pressKey('s', { ctrl: true }); k.pressKey('\x1b[3~'); await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('永久删除 Codex 会话')
    k.pressKey('ESCAPE'); expect(remove).not.toHaveBeenCalled()
    k.pressKey('\x1b[3~'); catalog.entries = [catalog.entries[0]]; catalog['changed']()
    k.pressEnter(); await ui.renderOnce()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove.mock.calls[0][0].id).toBe('two')
    expect(forget).toHaveBeenCalledWith('two')
  } finally { ui.renderer.destroy(); forget.mockRestore(); remove.mockRestore(); refresh.mockRestore() }
})

test('tool permissions do not answer elicitation or create persistent allow rules', () => {
  const result = permission('session/request_permission', { options: [
    { kind: 'allow_always', optionId: 'global' }, { kind: 'allow_once', optionId: 'local' },
  ] })
  expect(result?.outcome?.optionId).toBe('local')
  expect(permission('elicitation/create', {})).toBeUndefined()
})

test('Codex final event does not duplicate streamed text and other threads are isolated', () => {
  const tab = new Session('codex', '/tmp')
  tab.state.id = 'a'
  for (const threadId of ['a', 'b']) tab.event('item/agentMessage/delta', { threadId, itemId: 'x', delta: 'abc' })
  expect(tab.state.messages[0].text).toBe('abc')
  tab.event('item/completed', { threadId: 'a', item: { type: 'agentMessage', id: 'x', text: 'abcd' } })
  expect(tab.state.messages.map(m => m.text)).toEqual(['abcd'])
})

test('thinking display, clear, reopen, and new are local commands even with arguments', async () => {
  const tab = new Session('agy', '/tmp')
  tab.state.messages.push({ kind: 'user', text: 'original prompt' })
  for (const text of ['visible ', 'progress']) tab.event('session/update', { update: {
    sessionUpdate: 'agent_thought_chunk', messageId: 'step', content: { type: 'text', text },
  } })
  tab.event('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } } })
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 92, height: 28, kittyKeyboard: true })
  const command = async (text: string) => {
    await ui.mockInput.typeText(text); ui.mockInput.pressEnter(); await ui.renderOnce(); return ui.captureCharFrame()
  }
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('○ 思考 (visible progress)')
    expect(await command('/think on')).toContain('▾ 思考')
    expect(await command('/thinking off')).not.toContain('visible progress')
    expect(await command('/think summary')).toContain('○ 思考 (visible progress)')
    expect(tab.state.messages.map(m => m.text)).toEqual(['original prompt', 'reply'])
    tab.state.phase = '生成中'
    expect(await command('/clear')).toContain('original prompt')
    tab.state.phase = ''
    const blank = await command('/clear')
    expect(blank).not.toMatch(/original prompt|2 AGY/)
    expect(await command('/reopen')).toContain('original prompt')
    expect(await command('/new')).toContain('3 AGY')
    expect(await command('/missing-command on')).toContain('未找到该命令')
    expect(send).not.toHaveBeenCalled()
  } finally { ui.renderer.destroy(); send.mockRestore(); commands.mockRestore(); refresh.mockRestore() }
})

test('Codex reasoning summaries stay distinct from replies and do not change effort', async () => {
  const tab = new Session('codex', '/tmp')
  const calls: Payload[] = []
  Object.assign(tab, { connected: true, rpc: { close() {}, call: async (method: string, params: Payload) => {
    calls.push({ method, ...params }); return { turn: { id: 'turn' } }
  } } })
  tab.state.id = 'thread'; tab.state.effort = 'high'; tab.state.showThinking = true
  await tab.send('test')
  tab.event('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'partial' })
  tab.event('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['summary'] } })
  tab.event('turn/completed', { turn: { id: 'turn' } })
  expect(tab.state.messages[0].thoughts).toEqual([{ id: 'r', text: 'summary' }])
  expect(tab.state.messages).toHaveLength(1)
  expect(calls[0]).toMatchObject({ method: 'turn/start', effort: 'high', summary: 'auto' })
  await tab.compact()
  expect(calls[1]).toEqual({ method: 'thread/compact/start', threadId: 'thread' })
  tab.close()
})

test('multiline drafts survive Harness and tab navigation, commands remain local', async () => {
  const screen = await testRender(() => <App cwd={process.cwd()} harness="opencode" />, { width: 100, height: 28, kittyKeyboard: true })
  const key = screen.mockInput
  try {
    await screen.renderOnce()
    await key.typeText('first')
    key.pressEnter({shift:true})
    await key.typeText('second')
    key.pressKey('n',{ ctrl:true })
    await screen.renderOnce()
    await key.typeText('/harness')
    key.pressEnter()
    await screen.renderOnce()
    expect(screen.captureCharFrame()).toContain('Harness')
    key.pressKey('ARROW_DOWN'); key.pressEnter()
    await screen.renderOnce()
    expect(screen.captureCharFrame()).toContain('2 AGY')
    expect(screen.captureCharFrame()).not.toContain('first')
    key.pressKey('k',{ meta:true })
    await screen.renderOnce()
    expect(screen.captureCharFrame()).toMatch(/first *\n[^\n]*second/)
    key.pressKey('j',{ meta:true }); key.pressKey('w',{ ctrl:true })
    await screen.renderOnce()
    expect(screen.captureCharFrame()).not.toContain('2 AGY')
    expect(screen.captureCharFrame()).toContain('first')
  } finally { screen.renderer.destroy() }
})

test('two-stage Esc shows cancel hint, force-disconnects on second press and reloads latest history', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cacheRoot = mkdtempSync(join(tmpdir(), 'deck-cache-'))
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheRoot
  const tab = new Session('agy', '/tmp')
  const events: string[] = []
  let resolvePrompt!: (p: Payload) => void
  let loads = 0
  const makeRpc = () => ({
    onEvent: (_m: string, _p: Payload) => {},
    onRequest: () => undefined,
    onExit: () => {},
    init: async () => ({}),
    notify: (method: string) => { events.push(`notify:${method}`) },
    close: () => { events.push('close') },
    call: async (method: string) => {
      events.push(`call:${method}`)
      if (method === 'session/load') {
        loads++
        return { sessionId: 'agy-s1' }
      }
      if (method === 'session/prompt') {
        return await new Promise<Payload>(r => { resolvePrompt = r })
      }
      return {}
    },
  })
  try {
    tab.acquire = () => makeRpc() as any
    tab.state.id = 'agy-s1'
    await tab.resume()
    expect(loads).toBe(1)

    const pending = tab.send('run hung tool')
    await Bun.sleep(10)
    expect(tab.state.phase).toBe('生成中')
    expect(tab.state.phaseHint).toBe('')

    // First Esc: sends session/cancel and surfaces explicit feedback
    tab.stop()
    expect(events).toContain('notify:session/cancel')
    expect(tab.state.phase).toBe('生成中')
    expect(tab.state.phaseHint).toContain('再按 Esc 强制断开')

    // Second Esc: kills hung RPC and automatically reloads session history
    tab.stop()
    await Bun.sleep(20)
    expect(events).toContain('close')
    expect(loads).toBe(2)
    expect(tab.state.phase).toBe('')
    expect(tab.state.phaseHint).toBe('')
    resolvePrompt?.({ stopReason: 'cancelled' })
    await pending
  } finally {
    tab.close()
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

test('silent turn reports tool-wait hint and clears it when live activity resumes', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cacheRoot = mkdtempSync(join(tmpdir(), 'deck-cache-'))
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheRoot
  const tab = new Session('agy', '/tmp')
  let resolvePrompt!: (p: Payload) => void
  Object.assign(tab, {
    connected: true,
    rpc: {
      close() {},
      notify() {},
      call: async (method: string) => method === 'session/prompt' ? await new Promise<Payload>(r => { resolvePrompt = r }) : {},
    },
  })
  try {
    tab.state.id = 'agy-s2'
    const pending = tab.send('check')
    await Bun.sleep(5)
    tab.event('session/update', { sessionId: 'agy-s2', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'find ~', status: 'in_progress' } })

    tab.checkStale(Date.now() + 125_000)
    expect(tab.state.phaseHint).toBe('等待工具中 (2m)')

    // Resuming live output clears the stale hint immediately
    tab.event('session/update', { sessionId: 'agy-s2', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } })
    expect(tab.state.phaseHint).toBe('')

    tab.checkStale(Date.now() + 65_000)
    expect(tab.state.phaseHint).toBe('静默等待中 (1m)')

    resolvePrompt({ stopReason: 'end_turn' })
    await pending
    expect(tab.state.phase).toBe('')
    expect(tab.state.phaseHint).toBe('')
  } finally {
    tab.close()
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

test('AGY transcript watcher auto-reloads idle tab without falsely flagging active turns (#11)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'deck-agy-sync-'))
  const prev = process.env.AGY_APP_DATA_DIR
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.AGY_APP_DATA_DIR = root
  process.env.XDG_CACHE_HOME = root
  const id = 'agy-ext-1'
  const logDir = join(root, 'brain', id, '.system_generated', 'logs')
  const logFile = join(logDir, 'transcript.jsonl')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(logFile, '{"step":1}\n')

  let loads = 0
  let resolvePrompt!: (p: Payload) => void
  const tab = new Session('agy', '/tmp')
  tab.transcriptGraceMs = 0
  tab.acquire = () => ({
    onEvent: (_m: string, _p: Payload) => {},
    onRequest: () => undefined,
    onExit: () => {},
    init: async () => ({}),
    notify: () => {},
    close: () => {},
    call: async (method: string) => {
      if (method === 'session/load') { loads++; return { sessionId: id } }
      if (method === 'session/prompt') return await new Promise<Payload>(r => { resolvePrompt = r })
      return {}
    },
  }) as any

  try {
    tab.state.id = id
    await tab.resume()
    expect(loads).toBe(1)

    // External native agy appends while deck tab is idle -> auto-reloads
    writeFileSync(logFile, '{"step":1}\n{"step":2,"from":"native-agy"}\n')
    tab.handleTranscriptChange()
    await Bun.sleep(20)
    expect(loads).toBe(2)

    // Active turn writing its own transcript after >3s silence must NOT trigger false 外部已更新
    const pending = tab.send('still waiting')
    await Bun.sleep(5)
    Object.assign(tab, { lastActivityAt: Date.now() - 10_000 })
    writeFileSync(logFile, '{"step":1}\n{"step":2}\n{"type":"ASSISTANT_MESSAGE","text":"working"}\n')
    tab.handleTranscriptChange()
    expect(tab.state.phaseHint).toBe('')

    // Stall check still reports silent wait cleanly
    Object.assign(tab, { lastActivityAt: Date.now() - 70_000 })
    tab.checkStale()
    expect(tab.state.phaseHint).toContain('静默等待中')

    // Upstream retry error in transcript surfaces concise retry hint, then clears when ACP resumes
    writeFileSync(logFile, '{"step":1}\n{"type":"ERROR_MESSAGE","error":"429 RESOURCE_EXHAUSTED retrying"}\n')
    tab.handleTranscriptChange()
    expect(tab.state.phaseHint).toContain('上游重试中')

    tab.event('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'back' } } })
    expect(tab.state.phaseHint).toBe('')

    // /reload still forces reconnect and clears active state
    await tab.reload()
    expect(loads).toBe(3)
    expect(tab.state.phase).toBe('')
    expect(tab.state.phaseHint).toBe('')
    resolvePrompt?.({ stopReason: 'cancelled' })
    await pending
  } finally {
    tab.close()
    if (prev == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prev
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(root, { recursive: true, force: true })
  }
})

test('/tools switches between compact grouped rows, hidden completed tools, and full borderless rows', async () => {
  const { classifyTool, summarizeTools } = await import('../src/view')
  const tools = [
    { kind: 'tool' as const, id: '1', text: 'echo "=== 1 ==="', status: 'completed' },
    { kind: 'tool' as const, id: '2', text: 'rm -f ~/.cache/test.json', status: 'completed' },
    { kind: 'tool' as const, id: '3', text: 'File ../projects/demo-app/test/deck.test.tsx', status: 'completed' },
    { kind: 'tool' as const, id: '4', text: 'cd ~/projects/demo-app && bun test', status: 'completed' },
  ]
  expect(classifyTool(tools[2])).toEqual({ category: 'Edited', label: 'deck.test.tsx' })
  expect(summarizeTools(tools).map(r => r.headline)).toEqual(['Ran 3 commands', 'Edited 1 file'])

  const tab = new Session('agy', '/tmp')
  tab.state.messages.push(
    { kind: 'user', text: '检查同步' },
    ...tools,
    { kind: 'tool', id: '5', text: 'git push', status: 'failed' },
    { kind: 'assistant', text: '已完成' },
  )
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 100, height: 28, kittyKeyboard: true })
  const command = async (text: string) => {
    await ui.mockInput.typeText(text); ui.mockInput.pressEnter(); await ui.renderOnce(); return ui.captureCharFrame()
  }
  try {
    await ui.renderOnce()
    const compact = ui.captureCharFrame()
    expect(compact).toContain('Ran 3 commands')
    expect(compact).toContain('Edited 1 file (deck.test.tsx)')
    expect(compact).toContain('git push')
    expect(compact).toContain('failed')

    const hidden = await command('/tools hide')
    expect(hidden).not.toContain('Ran 3 commands')
    expect(hidden).not.toContain('Edited 1 file')
    expect(hidden).toContain('git push')
    expect(hidden).toContain('已完成')

    const full = await command('/tools full')
    expect(full).toContain('rm -f ~/.cache/test.json')
    expect(full).toContain('deck.test.tsx')
    expect(send).not.toHaveBeenCalled()
  } finally { ui.renderer.destroy(); send.mockRestore(); commands.mockRestore(); refresh.mockRestore() }
})

test('textarea expands on soft-wrapped CJK lines and keeps earlier lines visible', async () => {
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" />, { width: 50, height: 20, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    await ui.mockInput.typeText('第一行很长很长很长很长很长很长很长很长很长很长很长很长第二行可见吗')
    await ui.renderOnce()
    await Bun.sleep(10)
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain('第一行很长')
    expect(frame).toContain('第二行可见吗')
  } finally { ui.renderer.destroy() }
})

test('AGY replay hydrates uploaded images from transcript.jsonl lazily', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { hydrateAgyImages, messagePhotos } = await import('../src/session')
  const root = mkdtempSync(join(tmpdir(), 'deck-agy-img-'))
  const prev = process.env.AGY_APP_DATA_DIR
  process.env.AGY_APP_DATA_DIR = root
  const id = 'agy-img-1'
  const brain = join(root, 'brain', id)
  const uploadDir = join(brain, '.user_uploaded')
  const logDir = join(brain, '.system_generated', 'logs')
  mkdirSync(uploadDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  // Minimal valid 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
  const imgPath = join(uploadDir, 'uploaded_media_1.png')
  writeFileSync(imgPath, png)
  writeFileSync(join(logDir, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    content: `<USER_REQUEST>\n看下这张图\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe user has uploaded 1 image(s):\n- ${imgPath}\n</ADDITIONAL_METADATA>`,
  }) + '\n')
  try {
    const msgs: import('../src/session').Message[] = [{ kind: 'user', text: '看下这张图' }]
    hydrateAgyImages(id, msgs)
    expect(msgs[0].historyImages).toHaveLength(1)
    const loaded = messagePhotos(msgs[0])
    expect(loaded).toHaveLength(1)
    expect(loaded![0]).toMatchObject({ width: 1, height: 1, mime: 'image/png', name: 'uploaded_media_1.png' })
    expect(msgs[0].historyImages![0].encoded()).toBe(png.toString('base64'))
  } finally {
    if (prev == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prev
    rmSync(root, { recursive: true, force: true })
  }
})

test('mid-turn enqueue holds follow-up prompt while generating and auto-sends after completion', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cacheRoot = mkdtempSync(join(tmpdir(), 'deck-q-cache-'))
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheRoot
  const tab = new Session('agy', '/tmp')
  const prompts: string[] = []
  const resolvers: ((p: Payload) => void)[] = []
  Object.assign(tab, {
    connected: true,
    rpc: {
      close() {},
      notify() {},
      call: async (method: string, params: Payload) => {
        if (method === 'session/prompt') {
          prompts.push(params.prompt.map((b: Payload) => b.text ?? '[img]').join(''))
          return await new Promise<Payload>(r => { resolvers.push(r) })
        }
        return {}
      },
    },
  })
  try {
    tab.state.id = 'agy-q1'
    const first = tab.send('第一条')
    await Bun.sleep(5)
    expect(tab.state.phase).toBe('生成中')

    // Enqueue two messages while first turn is running, remove the second
    void tab.enqueue('插话第二条')
    void tab.enqueue('要撤回的第三条')
    expect(tab.state.queued.map(q => q.text)).toEqual(['插话第二条', '要撤回的第三条'])
    tab.unqueue(tab.state.queued[1].id)
    expect(tab.state.queued.map(q => q.text)).toEqual(['插话第二条'])

    // Finish first turn -> queued message automatically fires
    resolvers[0]({ stopReason: 'end_turn' })
    await first
    await Bun.sleep(15)
    expect(prompts).toEqual(['第一条', '插话第二条'])
    expect(tab.state.queued).toHaveLength(0)
    expect(tab.state.phase).toBe('生成中')

    resolvers[1]({ stopReason: 'end_turn' })
    await Bun.sleep(10)
    expect(tab.state.phase).toBe('')
  } finally {
    tab.close()
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

test('expanded tool detail persists across incoming tools and grep classifies as Ran', async () => {
  const { classifyTool } = await import('../src/view')
  expect(classifyTool({ kind: 'tool', text: 'grep -n foo bar.ts | head -10', status: 'completed' }).category).toBe('Ran')

  const tab = new Session('agy', '/tmp')
  tab.state.messages.push(
    { kind: 'user', text: '测试展开稳定性' },
    { kind: 'tool', id: 'err-1', text: 'File src/app.tsx', status: 'failed', detail: 'ERROR_DETAIL_STAYS_OPEN' },
  )
  tab.state.expanded['tool:err-1'] = true
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 100, height: 28, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('ERROR_DETAIL_STAYS_OPEN')

    // Stream new tool calls below — expanded tool detail must NOT collapse
    tab.state.messages.push(
      { kind: 'tool', id: 'ok-2', text: 'bun test', status: 'completed' },
      { kind: 'tool', id: 'ok-3', text: 'echo done', status: 'completed' },
    )
    await ui.renderOnce()
    const after = ui.captureCharFrame()
    expect(after).toContain('ERROR_DETAIL_STAYS_OPEN')
    expect(after).toContain('Ran 2 commands')
  } finally { ui.renderer.destroy(); send.mockRestore(); commands.mockRestore(); refresh.mockRestore() }
})

test('windowOffset counts grouped tool runs as one item so compact/hide views show full recent turns', async () => {
  const { windowOffset } = await import('../src/view')
  const msgs: import('../src/session').Message[] = []
  // 10 turns, each with 1 user + 12 completed tools + 1 assistant = 140 raw messages
  for (let t = 0; t < 10; t++) {
    msgs.push({ kind: 'user', text: `Q${t}` })
    for (let k = 0; k < 12; k++) msgs.push({ kind: 'tool', id: `${t}-${k}`, text: `echo ${k}`, status: 'completed' })
    msgs.push({ kind: 'assistant', text: `A${t}` })
  }
  // Old raw slicing (140 - 36 = 104) only showed ~2.5 turns; compact mode (36 items) shows all 10 turns (30 items)
  expect(windowOffset(msgs, msgs.length, 36, 'full')).toBe(104)
  expect(windowOffset(msgs, msgs.length, 36, 'compact')).toBe(0)
  expect(windowOffset(msgs, msgs.length, 10, 'hide')).toBe(70) // last 5 full turns (10 user+assistant msgs)
})

test('project cleanup protects top-level dirs, cleans git repos safely, and deletes all project sessions', async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = await import('node:fs')
  const { homedir, tmpdir } = await import('node:os')
  const { join, resolve } = await import('node:path')
  const { isProtectedDirectory, inspectGitRepo, gitCleanProject, deleteProjectSessions } = await import('../src/manage')

  // Safety guardrails block critical top-level directories, install root, and user-configured paths
  expect(isProtectedDirectory('/')).toBe(true)
  expect(isProtectedDirectory(homedir())).toBe(true)
  expect(isProtectedDirectory(join(homedir(), 'Downloads'))).toBe(true)
  expect(isProtectedDirectory(join(homedir(), '.ssh'))).toBe(true)
  expect(isProtectedDirectory(resolve(import.meta.dir, '..'))).toBe(true)
  const customProtected = mkdtempSync(join(tmpdir(), 'deck-protected-'))
  const linkRoot = mkdtempSync(join(tmpdir(), 'deck-link-'))
  const { symlinkSync } = await import('node:fs')
  const protectedLink = join(linkRoot, 'alias')
  symlinkSync(customProtected, protectedLink)
  const prevProtected = process.env.AGENT_DECK_PROTECTED_DIRS
  process.env.AGENT_DECK_PROTECTED_DIRS = customProtected
  try {
    expect(isProtectedDirectory(customProtected)).toBe(true)
    expect(isProtectedDirectory(protectedLink)).toBe(true)
  } finally {
    if (prevProtected === undefined) delete process.env.AGENT_DECK_PROTECTED_DIRS
    else process.env.AGENT_DECK_PROTECTED_DIRS = prevProtected
    rmSync(linkRoot, { recursive: true, force: true })
    rmSync(customProtected, { recursive: true, force: true })
  }

  const repo = mkdtempSync(join(tmpdir(), 'deck-git-clean-'))
  expect(isProtectedDirectory(repo)).toBe(false)
  try {
    const git = (...args: string[]) => Bun.spawnSync(['git', '-C', repo, ...args], { stdout: 'pipe', stderr: 'pipe' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    writeFileSync(join(repo, '.gitignore'), '.env\n')
    writeFileSync(join(repo, 'app.txt'), 'original\n')
    git('add', '.gitignore', 'app.txt')
    git('commit', '-q', '-m', 'init')

    // Simulate agent edits + untracked generated file + ignored secret file
    writeFileSync(join(repo, 'app.txt'), 'modified-by-agent\n')
    writeFileSync(join(repo, 'generated.tmp'), 'junk')
    writeFileSync(join(repo, '.env'), 'KEEP_SECRET=1\n')

    const info = await inspectGitRepo(repo)
    expect(info).toEqual({ isRepo: true, isRoot: true, dirtyCount: 1, untrackedCount: 1 })

    await gitCleanProject(repo)
    expect(readFileSync(join(repo, 'app.txt'), 'utf8')).toBe('original\n')
    expect(existsSync(join(repo, 'generated.tmp'))).toBe(false)
    expect(existsSync(join(repo, '.env'))).toBe(true)

    const deletedIds: string[] = []
    const res = await deleteProjectSessions([
      { id: '1', cwd: repo, harness: 'agy', title: 'A', updated: 1 },
      { id: '2', cwd: repo, harness: 'opencode', title: 'B', updated: 2 },
    ], async e => { deletedIds.push(`${e.harness}:${e.id}`) })
    expect(res).toEqual({ deleted: 2, failed: [] })
    expect(deletedIds).toEqual(['agy:1', 'opencode:2'])
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test('steer uses native turn/steer for Codex and concurrent prompt handoff for AGY', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const cacheRoot = mkdtempSync(join(tmpdir(), 'deck-steer-cache-'))
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cacheRoot

  // 1. Codex native turn/steer
  const codex = new Session('codex', '/tmp')
  const codexCalls: Payload[] = []
  Object.assign(codex, {
    connected: true,
    rpc: {
      close() {},
      call: async (method: string, params: Payload) => {
        codexCalls.push({ method, ...params })
        if (method === 'turn/start') return { turn: { id: 'turn-1' } }
        return {}
      },
    },
  })
  codex.state.id = 'thread-1'
  await codex.send('initial codex task')
  await codex.steer('pivot now')
  expect(codexCalls.some(c => c.method === 'turn/steer' && c.expectedTurnId === 'turn-1' && c.threadId === 'thread-1')).toBe(true)
  expect(codex.state.messages.at(-1)?.text).toBe('pivot now')
  codex.close()

  // 2. AGY native mid-turn steer via concurrent session/prompt (handoff without cancel)
  const agy = new Session('agy', '/tmp')
  const agyEvents: string[] = []
  const resolvers: ((p: Payload) => void)[] = []
  Object.assign(agy, {
    connected: true,
    rpc: {
      close() {},
      notify: (method: string) => { agyEvents.push(`notify:${method}`) },
      call: async (method: string, params: Payload) => {
        if (method === 'session/prompt') {
          agyEvents.push(`prompt:${params.prompt[0].text}`)
          return await new Promise<Payload>(r => { resolvers.push(r) })
        }
        return {}
      },
    },
  })
  try {
    agy.state.id = 'agy-steer-1'
    const first = agy.send('slow turn')
    await Bun.sleep(5)
    void agy.enqueue('queued turn')
    const qid = agy.state.queued[0].id
    const steered = agy.steerQueued(qid)
    await Bun.sleep(5)
    // Concurrent prompt sent immediately WITHOUT session/cancel
    expect(agyEvents).toEqual(['prompt:slow turn', 'prompt:queued turn'])
    // First prompt hands off early — phase MUST remain '生成中' while steered prompt runs
    resolvers[0]({ stopReason: 'end_turn' })
    await first
    expect(agy.state.phase).toBe('生成中')
    // Only when the steered prompt finishes does phase clear
    resolvers[1]({ stopReason: 'end_turn' })
    await steered
    expect(agy.state.phase).toBe('')
  } finally {
    agy.close()
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(cacheRoot, { recursive: true, force: true })
  }
})

test('double Esc is required to stop a running task, while single Esc only prompts', async () => {
  const tab = new Session('agy', '/tmp')
  tab.state.phase = '生成中'
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const stop = spyOn(tab, 'stop').mockImplementation(() => {
    tab.state.phaseHint = '正在取消 · 再按 Esc 强制断开'
  })
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 100, height: 24, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('双击 esc')

    // 1st Esc must NOT stop the running task; it only prompts
    ui.mockInput.pressKey('ESCAPE')
    await ui.renderOnce()
    expect(stop).toHaveBeenCalledTimes(0)
    expect(ui.captureCharFrame()).toContain('再按一次 Esc 停止当前任务')

    // 2nd Esc within 1500ms stops the task
    ui.mockInput.pressKey('ESCAPE')
    await ui.renderOnce()
    expect(stop).toHaveBeenCalledTimes(1)

    // 3rd Esc while already cancelling immediately triggers force-stop
    ui.mockInput.pressKey('ESCAPE')
    await ui.renderOnce()
    expect(stop).toHaveBeenCalledTimes(2)
  } finally {
    ui.renderer.destroy()
    stop.mockRestore()
    send.mockRestore()
    commands.mockRestore()
    refresh.mockRestore()
  }
})

test('folder picker lists subdirectories and completes paths on Tab', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { folderCompletions, completeFolderInput } = await import('../src/history')

  const root = mkdtempSync(join(tmpdir(), 'deck-folder-comp-'))
  mkdirSync(join(root, 'acme-labs', 'sample-dotfiles'), { recursive: true })
  mkdirSync(join(root, 'agent-deck'), { recursive: true })
  mkdirSync(join(root, 'agent-tools'), { recursive: true })
  mkdirSync(join(root, '.secret-dir'), { recursive: true })
  writeFileSync(join(root, 'plain-file.txt'), 'not a dir')

  // Unit assertions on helper
  expect(folderCompletions(root, '').map(c => c.name)).toEqual(['acme-labs', 'agent-deck', 'agent-tools'])
  expect(folderCompletions(root, '.').map(c => c.name)).toEqual(['.secret-dir'])
  const twoAgents = folderCompletions(root, './ag')
  expect(twoAgents.map(c => c.fill)).toEqual(['./agent-deck/', './agent-tools/'])
  expect(completeFolderInput('./ag', twoAgents)).toBe('./agent-')

  // Live UI Tab completion inside folder modal
  const tab = new Session('agy', root)
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={root} harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />, { width: 100, height: 24, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    await ui.mockInput.typeText('/new-project')
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    // Empty folder modal immediately lists subdirectories
    expect(ui.captureCharFrame()).toContain('acme-labs/')
    expect(ui.captureCharFrame()).toContain('Tab 补全目录')

    // Type ./ac -> Tab completes to ./acme-labs/ and shows sample-dotfiles/
    await ui.mockInput.typeText('./ac')
    await ui.renderOnce()
    ui.mockInput.pressTab()
    await ui.renderOnce()
    const frame1 = ui.captureCharFrame()
    expect(frame1).toContain('./acme-labs/')
    expect(frame1).toContain('sample-dotfiles/')

    // Tab again drills into ./acme-labs/sample-dotfiles/
    ui.mockInput.pressTab()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('./acme-labs/sample-dotfiles/')
  } finally {
    ui.renderer.destroy()
    send.mockRestore()
    commands.mockRestore()
    refresh.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('AGY trailing ERROR_MESSAGE and abnormal ACP stopReason surface as error rows', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const appData = mkdtempSync(join(tmpdir(), 'deck-agy-err-'))
  const cacheDir = mkdtempSync(join(tmpdir(), 'deck-agy-cache-'))
  const prevApp = process.env.AGY_APP_DATA_DIR
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.AGY_APP_DATA_DIR = appData
  process.env.XDG_CACHE_HOME = cacheDir
  const id = 'err-session-1'
  const logDir = join(appData, 'brain', id, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(join(logDir, 'transcript.jsonl'), [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\nhi\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', error: 'API error (attempt 1): streamGenerateContent: EOF' }),
  ].join('\n') + '\n')

  const agy = new Session('agy', '/tmp')
  const prompts: string[] = []
  Object.assign(agy, {
    connected: true,
    rpc: {
      close() {},
      notify() {},
      call: async (method: string, params: Payload) => {
        if (method === 'session/prompt') {
          prompts.push(params.prompt[0].text)
          return { stopReason: 'end_turn' }
        }
        return {}
      },
    },
  })
  try {
    agy.state.id = id
    await agy.send('hi')
    expect(agy.state.messages.at(-1)).toEqual({
      kind: 'error',
      text: 'API error (attempt 1): streamGenerateContent: EOF',
    })

    // Non-end_turn stopReason without transcript error also surfaces an error
    const oc = new Session('opencode', '/tmp')
    Object.assign(oc, {
      connected: true,
      rpc: {
        close() {},
        notify() {},
        call: async (method: string) => method === 'session/prompt' ? { stopReason: 'refusal' } : {},
      },
    })
    oc.state.id = 'oc-1'
    await oc.send('test')
    expect(oc.state.messages.at(-1)).toEqual({ kind: 'error', text: '生成异常结束 (refusal)' })
    oc.close()
  } finally {
    agy.close()
    if (prevApp == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prevApp
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(appData, { recursive: true, force: true })
    rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('exit shortcuts (Ctrl+C, Ctrl+D) and commands (/exit, /q, bare exit) match OpenCode ergonomics', async () => {
  const { openCodeAPI } = await import('../src/opencode-api')
  void openCodeAPI
  const send = spyOn(Session.prototype, 'send').mockResolvedValue(undefined)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  try {
    // 1. Ctrl+C clears non-empty draft without exiting; second Ctrl+C on empty input exits
    const tab1 = new Session('opencode', '/tmp')
    const ui1 = await testRender(() => <App cwd="/tmp" harness="opencode" workspace={{ tabs: [tab1], active: 0, sidebar: false }} />,
      { width: 96, height: 24, kittyKeyboard: true, exitOnCtrlC: false })
    const destroy1 = spyOn(ui1.renderer, 'destroy').mockImplementation(() => {})
    try {
      await ui1.renderOnce()
      await ui1.mockInput.typeText('keep editing')
      await ui1.renderOnce()
      ui1.mockInput.pressKey('c', { ctrl: true })
      await ui1.renderOnce()
      expect(tab1.state.draft).toBe('')
      expect(destroy1).not.toHaveBeenCalled()

      ui1.mockInput.pressKey('c', { ctrl: true })
      await ui1.renderOnce()
      expect(destroy1).toHaveBeenCalledTimes(1)
    } finally {
      destroy1.mockRestore()
      ui1.renderer.destroy()
    }

    // 2. Ctrl+D on empty input exits; /exit on OpenCode tab exits; bare :q exits without sending
    for (const action of ['ctrl+d', '/exit', '/q', ':q'] as const) {
      const tab = new Session('opencode', '/tmp')
      const ui = await testRender(() => <App cwd="/tmp" harness="opencode" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
        { width: 96, height: 24, kittyKeyboard: true, exitOnCtrlC: false })
      const destroy = spyOn(ui.renderer, 'destroy').mockImplementation(() => {})
      try {
        await ui.renderOnce()
        if (action === 'ctrl+d') {
          ui.mockInput.pressKey('d', { ctrl: true })
        } else {
          await ui.mockInput.typeText(action)
          ui.mockInput.pressEnter()
        }
        await ui.renderOnce()
        expect(destroy).toHaveBeenCalledTimes(1)
        expect(send).not.toHaveBeenCalled()
      } finally {
        destroy.mockRestore()
        ui.renderer.destroy()
      }
    }

    // 3. Standalone mode with an active turn on another tab requires double Ctrl+C to confirm exit
    const idleTab = new Session('agy', '/tmp')
    const busyTab = new Session('agy', '/tmp')
    busyTab.state.phase = '生成中'
    const ui3 = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [idleTab, busyTab], active: 0, sidebar: false }} />,
      { width: 96, height: 24, kittyKeyboard: true, exitOnCtrlC: false })
    const destroy3 = spyOn(ui3.renderer, 'destroy').mockImplementation(() => {})
    try {
      await ui3.renderOnce()
      ui3.mockInput.pressKey('c', { ctrl: true })
      await ui3.renderOnce()
      expect(destroy3).not.toHaveBeenCalled()
      expect(ui3.captureCharFrame()).toContain('再按一次 Ctrl+C 退出')

      ui3.mockInput.pressKey('c', { ctrl: true })
      await ui3.renderOnce()
      expect(destroy3).toHaveBeenCalledTimes(1)
    } finally {
      destroy3.mockRestore()
      ui3.renderer.destroy()
    }
  } finally {
    send.mockRestore()
    commands.mockRestore()
    refresh.mockRestore()
  }
})

test('blurred prompt textarea refocuses on Tab or typing without losing the first character', async () => {
  const tab = new Session('agy', '/tmp')
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
    { width: 96, height: 24, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    // Simulate focus loss caused by clicking outside the textarea
    ui.renderer.currentFocusedRenderable?.blur()
    expect(ui.renderer.currentFocusedRenderable).toBeNull()

    ui.mockInput.pressTab()
    await ui.renderOnce()
    expect(ui.renderer.currentFocusedRenderable).not.toBeNull()

    // Simulate losing focus again and directly typing a character
    ui.renderer.currentFocusedRenderable?.blur()
    expect(ui.renderer.currentFocusedRenderable).toBeNull()
    await ui.mockInput.typeText('hello')
    await ui.renderOnce()
    expect(ui.renderer.currentFocusedRenderable).not.toBeNull()
    expect(tab.state.draft).toBe('hello')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
  }
})

test('ProjectFooter wraps long paths cleanly, footer separates hints, and scrollboxes use multi-line wheel speed', async () => {
  const { defaultScrollSpeed, wheelScroll } = await import('../src/view')
  const prevSpeed = process.env.AGENT_DECK_SCROLL_SPEED
  try {
    delete process.env.AGENT_DECK_SCROLL_SPEED
    expect(defaultScrollSpeed()).toBe(3)
    expect(wheelScroll().tick()).toBe(3)

    process.env.AGENT_DECK_SCROLL_SPEED = '5'
    expect(defaultScrollSpeed()).toBe(5)
    expect(wheelScroll().tick()).toBe(5)

    process.env.AGENT_DECK_SCROLL_SPEED = '99'
    expect(defaultScrollSpeed()).toBe(10)
  } finally {
    if (prevSpeed == null) delete process.env.AGENT_DECK_SCROLL_SPEED
    else process.env.AGENT_DECK_SCROLL_SPEED = prevSpeed
  }

  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'deck-longpath-'))
  const deep = join(root, 'organization-workspace', 'very-long-repository-name', 'subpackage')
  mkdirSync(deep, { recursive: true })
  const tab = new Session('agy', deep)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={deep} harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: true }} />,
    { width: 120, height: 28, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    // Full path appears wrapped across lines inside the right sidebar ProjectFooter without ellipsis truncation
    const sidebarText = frame.split('\n').map(l => l.slice(-42).trim()).join('')
    expect(sidebarText).toContain(deep)
    // Footer hints are right-aligned separately from the path
    const footerLine = frame.split('\n').find(l => l.includes('ctrl+p 命令')) ?? ''
    expect(footerLine).toContain('ctrl+c 退出')
    expect(footerLine.indexOf('ctrl+p 命令')).toBeGreaterThan(50)
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Quota differentiates timeouts, retries with backoff, and allows immediate manual retry (#10)', async () => {
  let calls = 0
  const quota = new Quota('agy', async (_src, _cwd, signal) => {
    calls++
    if (calls === 1) {
      return { limits: [{ group: 'Gemini', window: '5h', remaining: 80 }], updated: Date.now() }
    }
    if (calls === 2) {
      await new Promise((_r, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(Error('timed out'), { name: 'TimeoutError' })), { once: true })
      })
    }
    return { limits: [{ group: 'Gemini', window: '5h', remaining: 75 }], updated: Date.now() }
  }, { timeoutMs: 25, retryDelays: [20] })

  try {
    await quota.refresh('/tmp', 'manual')
    expect(quota.snapshot().limits[0].remaining).toBe(80)
    expect(quota.snapshot().error).toBeUndefined()

    // Second manual refresh times out -> shows timeout text and schedules automatic retry
    await quota.refresh('/tmp', 'manual')
    expect(quota.snapshot().error).toBe('刷新超时 · 点此重试')
    expect(quota.snapshot().limits[0].remaining).toBe(80)

    // Backoff retry recovers automatically
    await Bun.sleep(60)
    expect(calls).toBe(3)
    expect(quota.snapshot().error).toBeUndefined()
    expect(quota.snapshot().limits[0].remaining).toBe(75)
  } finally {
    quota.close()
  }
})

test('Tab bar shows active accent indicator and clickable close buttons (#8)', async () => {
  const t1 = new Session('agy', '/tmp')
  const t2 = new Session('codex', '/tmp')
  const t3 = new Session('opencode', '/tmp')
  t1.state.title = 'First Tab'
  t2.state.title = 'Second Tab'
  t3.state.title = 'Third Tab'
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [t1, t2, t3], active: 0, sidebar: false }} />,
    { width: 120, height: 24, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    const firstLine = () => ui.captureCharFrame().split('\n')[0] ?? ''
    expect(firstLine()).toContain('▎1 AGY')
    expect(firstLine()).toContain('×')

    // Click × on background tab #2 (Second Tab) -> closes tab #2 while staying on tab #1
    const line1 = firstLine()
    const secondCloseX = line1.indexOf('×', line1.indexOf('Second Tab'))
    expect(secondCloseX).toBeGreaterThan(0)
    await ui.mockMouse.click(secondCloseX, 0)
    await ui.renderOnce()
    expect(firstLine()).toContain('First Tab')
    expect(firstLine()).not.toContain('Second Tab')
    expect(firstLine()).toContain('Third Tab')

    // Mark active tab #1 busy -> clicking its × is blocked
    t1.state.phase = '生成中'
    await ui.renderOnce()
    const lineBusy = firstLine()
    const firstCloseX = lineBusy.indexOf('×', lineBusy.indexOf('First Tab'))
    await ui.mockMouse.click(firstCloseX, 0)
    await ui.renderOnce()
    expect(firstLine()).toContain('First Tab')
    expect(ui.captureCharFrame()).toContain('请等待当前操作结束或双击 Esc 停止任务')

    // Clear phase, close tab #1 and then close the final tab -> replaces with a fresh tab
    t1.state.phase = ''
    await ui.renderOnce()
    await ui.mockMouse.click(firstCloseX, 0)
    await ui.renderOnce()
    expect(firstLine()).not.toContain('First Tab')
    expect(firstLine()).toContain('Third Tab')

    const lastLine = firstLine()
    const lastCloseX = lastLine.indexOf('×', lastLine.indexOf('Third Tab'))
    await ui.mockMouse.click(lastCloseX, 0)
    await ui.renderOnce()
    expect(firstLine()).not.toContain('Third Tab')
    expect(firstLine()).toContain('▎1 ')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
  }
})

test('Session rename works across OpenCode, Codex, and AGY Ctrl+R with title override persistence (#6)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { readTitleOverrideSync } = await import('../src/history')

  // OpenCode calls PATCH /api/session/:id
  const ocCalls: { path: string; body?: Payload; method?: string }[] = []
  const apiSpy = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path: string, body?: Payload, method?: string) => {
    ocCalls.push({ path, body, method })
    return { id: 'oc-1', title: body?.title }
  })
  try {
    const oc = new Session('opencode', '/tmp')
    oc.state.id = 'oc-1'
    await oc.rename('Renamed OpenCode')
    expect(oc.state.title).toBe('Renamed OpenCode')
    expect(ocCalls[0]).toEqual({ path: 'session/oc-1', body: { title: 'Renamed OpenCode' }, method: 'PATCH' })
    oc.close()
  } finally {
    apiSpy.mockRestore()
  }

  // Codex calls thread/name/set
  const codexCalls: Payload[] = []
  const codex = new Session('codex', '/tmp')
  codex.state.id = 'thr-1'
  Object.assign(codex, {
    connected: true,
    rpc: {
      call: async (method: string, params: Payload) => { codexCalls.push({ method, ...params }); return {} },
      close() {},
    },
  })
  await codex.rename('Renamed Codex')
  expect(codex.state.title).toBe('Renamed Codex')
  expect(codexCalls[0]).toEqual({ method: 'thread/name/set', threadId: 'thr-1', name: 'Renamed Codex' })
  codex.close()

  // AGY Ctrl+R modal updates title and persists local title override
  const stateRoot = mkdtempSync(join(tmpdir(), 'deck-rename-state-'))
  const prevState = process.env.XDG_STATE_HOME
  process.env.XDG_STATE_HOME = stateRoot
  const agy = new Session('agy', '/tmp')
  agy.state.id = 'agy-rename-1'
  agy.state.title = 'Old AGY'
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [agy], active: 0, sidebar: false }} />,
    { width: 100, height: 24, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    ui.mockInput.pressKey('r', { ctrl: true })
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('重命名为：Old AGY')
    ui.mockInput.pressKey('u', { ctrl: true })
    await ui.mockInput.typeText('New AGY Title')
    ui.mockInput.pressEnter()
    await Bun.sleep(20)
    await ui.renderOnce()
    expect(agy.state.title).toBe('New AGY Title')
    expect(readTitleOverrideSync('agy', 'agy-rename-1')).toBe('New AGY Title')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    if (prevState == null) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = prevState
    rmSync(stateRoot, { recursive: true, force: true })
  }
})

test('/mcp slash completion and viewer work on AGY local inventory and Codex/OpenCode (#7)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { inspectMcp } = await import('../src/mcp')

  const root = mkdtempSync(join(tmpdir(), 'deck-mcp-'))
  const prevAgy = process.env.AGY_APP_DATA_DIR
  process.env.AGY_APP_DATA_DIR = root
  const srvDir = join(root, 'mcp', 'browsermcp')
  mkdirSync(srvDir, { recursive: true })
  writeFileSync(join(srvDir, 'browser.json'), '{}')
  writeFileSync(join(srvDir, 'screenshot.json'), '{}')
  writeFileSync(join(srvDir, 'instructions.md'), '# guide')

  const agy = new Session('agy', '/tmp')
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [agy], active: 0, sidebar: false }} />,
    { width: 110, height: 26, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    await ui.mockInput.typeText('/mc')
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('/mcp')
    expect(ui.captureCharFrame()).toContain('查看 MCP 服务器')

    // Run /mcp to open the viewer modal
    await ui.mockInput.typeText('p')
    ui.mockInput.pressEnter()
    await Bun.sleep(30)
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain('MCP 服务器')
    expect(frame).toContain('browsermcp')
    expect(frame).toContain('2 工具 · 含说明')
    expect(frame).toContain('browser, screenshot')
    expect(frame).toContain('Enter 刷新')
    expect(frame).toContain('Esc 返回')

    // Verify Codex cached panel reuse
    const codex = new Session('codex', '/tmp')
    codex.state.panels = { MCP: ['github · 12 tools'] }
    const codexReport = await inspectMcp(codex, new AbortController().signal)
    expect(codexReport.items).toEqual([{ name: 'github', status: '12 tools' }])
    codex.close()
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    if (prevAgy == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prevAgy
    rmSync(root, { recursive: true, force: true })
  }
})

test('@ mention autocompletes workspace files mid-prompt and ignores email addresses (#9)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { activeMention, applyMention, listWorkspaceEntries, rankMentions } = await import('../src/mentions')

  // Unit assertions
  expect(activeMention('user@example.com', 16)).toBeUndefined()
  const tok = activeMention('check @src/ap now', 13)
  expect(tok).toEqual({ start: 6, end: 13, query: 'src/ap' })
  const applied = applyMention('check @src/ap now', tok!, { kind: 'file', value: 'src/app.tsx', detail: '[file]' })
  expect(applied.text).toBe('check @src/app.tsx  now')

  const ws = mkdtempSync(join(tmpdir(), 'deck-mentions-'))
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(ws, 'src', 'app.tsx'), 'export {}')
  writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), '')

  const entries = await listWorkspaceEntries(ws, new AbortController().signal)
  expect(entries.some(e => e.value === 'src/app.tsx')).toBe(true)
  expect(entries.some(e => e.value.includes('node_modules'))).toBe(false)
  const ranked = rankMentions('app', entries, [{ name: 'commit', description: 'git commit' }])
  expect(ranked[0]?.value).toBe('src/app.tsx')

  // Live TUI check: mid-sentence @app Tab-completion
  const tab = new Session('agy', ws)
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={ws} harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
    { width: 110, height: 26, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    await ui.mockInput.typeText('请检查 @app')
    await Bun.sleep(40)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('@src/app.tsx')
    ui.mockInput.pressTab()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain('请检查 @src/app.tsx')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    rmSync(ws, { recursive: true, force: true })
  }
})

test('normalizeMarkdownLinks percent-encodes Chinese and spaced file:// links for OSC 8 without touching code blocks (#13)', async () => {
  const { normalizeMarkdownLinks } = await import('../src/view')

  // Chinese path + line fragment
  expect(normalizeMarkdownLinks('[说明.md](file:///home/user/文档/说明.md#L10-L20)'))
    .toBe('[说明.md](file:///home/user/%E6%96%87%E6%A1%A3/%E8%AF%B4%E6%98%8E.md#L10-L20)')

  // Spaces + Chinese + balanced parentheses + optional link title
  expect(normalizeMarkdownLinks('[笔记(1).md](file:///home/user/my notes/笔记(1).md "我的笔记")'))
    .toBe('[笔记(1).md](file:///home/user/my%20notes/%E7%AC%94%E8%AE%B0(1).md "我的笔记")')

  // Angle-bracketed destination
  expect(normalizeMarkdownLinks('[文档.md](<file:///home/user/my notes/文档.md>)'))
    .toBe('[文档.md](<file:///home/user/my%20notes/%E6%96%87%E6%A1%A3.md>)')

  // Already percent-encoded URL is not double-encoded
  const encoded = '[说明.md](file:///home/user/%E6%96%87%E6%A1%A3/%E8%AF%B4%E6%98%8E.md#L5)'
  expect(normalizeMarkdownLinks(encoded)).toBe(encoded)

  // Non-ASCII https URL is encoded, while invalid spaced https prose is untouched
  expect(normalizeMarkdownLinks('[维基](https://zh.wikipedia.org/wiki/中文?a=1#节)'))
    .toBe('[维基](https://zh.wikipedia.org/wiki/%E4%B8%AD%E6%96%87?a=1#%E8%8A%82)')
  expect(normalizeMarkdownLinks('[x](https://example.com not a url)'))
    .toBe('[x](https://example.com not a url)')

  // Inline code and fenced code blocks are preserved verbatim
  const withCode = [
    '见 `[示例](file:///tmp/中文.md)` 和 [真链接](file:///tmp/中文.md)。',
    '```markdown',
    '[代码块](file:///tmp/中文.md)',
    '```',
    '~~~',
    '[波浪块](file:///tmp/中文.md)',
    '~~~',
  ].join('\n')
  expect(normalizeMarkdownLinks(withCode)).toBe([
    '见 `[示例](file:///tmp/中文.md)` 和 [真链接](file:///tmp/%E4%B8%AD%E6%96%87.md)。',
    '```markdown',
    '[代码块](file:///tmp/中文.md)',
    '```',
    '~~~',
    '[波浪块](file:///tmp/中文.md)',
    '~~~',
  ].join('\n'))

  // Incomplete streaming link stays untouched until closed
  expect(normalizeMarkdownLinks('[说明.md](file:///home/user/文档/说明.md'))
    .toBe('[说明.md](file:///home/user/文档/说明.md')
})

test('readTranscriptTailLines and agyTrailingError read only the file tail safely across UTF-8 boundaries and long lines (#17)', async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { dirname, join } = await import('node:path')
  const { agyTranscriptPath, agyTrailingError, hydrateAgyImagesAsync, messagePhotos, readTranscriptTailLines } = await import('../src/session')
  const appData = mkdtempSync(join(tmpdir(), 'deck-tail-'))
  const saved = process.env.AGY_APP_DATA_DIR
  process.env.AGY_APP_DATA_DIR = appData
  try {
    const id = 'tail-test-session'
    const file = agyTranscriptPath(id)
    mkdirSync(dirname(file), { recursive: true })

    // 1. Large file (>256 KiB) with multi-byte UTF-8 lines crossing chunk boundaries + trailing blank lines
    const filler = JSON.stringify({ type: 'GENERIC', content: '中文测试🚀'.repeat(400) }) + '\n'
    const chunks = filler.repeat(80)
    const errLine = JSON.stringify({ type: 'ERROR_MESSAGE', error: 'API error: 中文超时 5m0s' })
    writeFileSync(file, chunks + errLine + '\n\n  \r\n')
    expect(readTranscriptTailLines(file, 2, 4096).length).toBe(2)
    expect(agyTrailingError(id)).toBe('API error: 中文超时 5m0s')

    // 2. Very long final ERROR_MESSAGE (> 40 KiB, exceeding default 32 KiB initial chunk)
    const longMsg = '长错误消息-' + '甲乙丙丁'.repeat(12_000)
    writeFileSync(file, filler.repeat(10) + JSON.stringify({ type: 'ERROR_MESSAGE', error: longMsg }) + '\n')
    expect(agyTrailingError(id)).toBe(longMsg)

    // 3. Non-error trailing line returns undefined
    writeFileSync(file, filler.repeat(10) + JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', content: '完成' }) + '\n')
    expect(agyTrailingError(id)).toBeUndefined()

    // 4. Async image hydration works without synchronous full-file read
    const uploadDir = join(appData, 'brain', id, '.user_uploaded')
    mkdirSync(uploadDir, { recursive: true })
    const imgPath = join(uploadDir, 'shot.png')
    writeFileSync(imgPath, Buffer.from(png, 'base64'))
    const userLine = JSON.stringify({
      type: 'USER_INPUT',
      content: `<USER_REQUEST>\n看图\n</USER_REQUEST>\nThe user has uploaded 1 image(s):\n- ${imgPath}\n`,
    })
    writeFileSync(file, userLine + '\n')
    const msgs: import('../src/session').Message[] = [{ kind: 'user', text: '看图' }]
    await hydrateAgyImagesAsync(id, msgs)
    expect(messagePhotos(msgs[0])?.length).toBe(1)
  } finally {
    if (saved == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = saved
    rmSync(appData, { recursive: true, force: true })
  }
})

test('checkStale and ToolGroup scope active tools to the current turn and treat cancelled tools as terminal (#21)', async () => {
  const { activeTurnTools, isCancelledToolStatus, isTerminalToolStatus } = await import('../src/session')
  expect(isCancelledToolStatus('cancelled')).toBe(true)
  expect(isCancelledToolStatus('aborted')).toBe(true)
  expect(isTerminalToolStatus('cancelled')).toBe(true)
  expect(isTerminalToolStatus('declined')).toBe(true)
  expect(isTerminalToolStatus('in_progress')).toBe(false)

  // Earlier turn left an orphaned in_progress tool and a cancelled tool; latest turn has no running tools
  const tab = new Session('agy', process.cwd())
  tab.state.messages = [
    { kind: 'user', text: 'first turn' },
    { kind: 'tool', id: 't1', text: '$ sleep 100', status: 'in_progress' },
    { kind: 'tool', id: 't2', text: '$ ls', status: 'cancelled' },
    { kind: 'assistant', text: 'interrupted' },
    { kind: 'user', text: 'second turn' },
    { kind: 'tool', id: 't3', text: '$ echo hi', status: 'cancelled' },
  ]
  expect(activeTurnTools(tab.state.messages)).toEqual([])
  tab.state.phase = '生成中'
  ;(tab as any).lastActivityAt = Date.now() - 125_000
  tab.checkStale()
  expect(tab.state.phaseHint).toBe('静默等待中 (2m)')

  // Adding a genuinely running tool in the current turn switches hint to 等待工具中
  tab.state.messages.push({ kind: 'tool', id: 't4', text: '$ bun test', status: 'in_progress' })
  tab.checkStale()
  expect(tab.state.phaseHint).toBe('等待工具中 (2m)')

  // In hide mode, cancelled tools collapse instead of rendering permanently expanded
  tab.state.phase = ''
  tab.state.toolDisplay = 'hide'
  tab.state.messages = [
    { kind: 'user', text: 'run' },
    { kind: 'tool', id: 'c1', text: '$ aborted-cmd', status: 'cancelled' },
    { kind: 'assistant', text: 'done' },
  ]
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={process.cwd()} harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
    { width: 100, height: 22, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain('aborted-cmd')
    tab.state.toolDisplay = 'full'
    await ui.renderOnce()
    const fullFrame = ui.captureCharFrame()
    expect(fullFrame).toContain('○')
    expect(fullFrame).toContain('cancelled')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    tab.close()
  }
})

test('idle AGY transcript sync reuses existing RPC without killing it and respects background task guards (#16, #18)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'deck-idle-sync-'))
  const prev = process.env.AGY_APP_DATA_DIR
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.AGY_APP_DATA_DIR = root
  process.env.XDG_CACHE_HOME = root
  const id = 'agy-nondestructive-1'
  const logDir = join(root, 'brain', id, '.system_generated', 'logs')
  const logFile = join(logDir, 'transcript.jsonl')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(logFile, '{"step":1}\n')

  let spawns = 0
  let loads = 0
  const closeCalls: { preserveGroup?: boolean }[] = []
  const tab = new Session('agy', '/tmp')
  tab.transcriptGraceMs = 0
  tab.transcriptSyncCooldownMs = 0
  tab.acquire = () => {
    spawns++
    return {
      onEvent: () => {},
      onRequest: () => undefined,
      onExit: () => {},
      init: async () => ({}),
      notify: () => {},
      close: (opts?: { preserveGroup?: boolean }) => { closeCalls.push(opts ?? {}) },
      call: async (method: string) => {
        if (method === 'session/load') { loads++; return { sessionId: id } }
        return {}
      },
    } as any
  }

  try {
    tab.state.id = id
    await tab.resume()
    expect(spawns).toBe(1)
    expect(loads).toBe(1)

    // Idle transcript update reuses the existing RPC without closing/respawning
    writeFileSync(logFile, '{"step":1}\n{"step":2}\n')
    tab.handleTranscriptChange()
    await Bun.sleep(20)
    expect(spawns).toBe(1)
    expect(loads).toBe(2)
    expect(closeCalls.length).toBe(0)

    // While background tasks are active, idle transcript writes do not kill or reload the RPC
    tab.state.backgroundTasks = 1
    writeFileSync(logFile, '{"step_index":1}\n{"step_index":2,"type":"GENERIC","status":"RUNNING","content":"Tool is running as a background task with task id: bg-sync-1"}\n')
    tab.handleTranscriptChange()
    await Bun.sleep(20)
    expect(spawns).toBe(1)
    expect(loads).toBe(2)
    expect(closeCalls.length).toBe(0)
    expect(tab.state.backgroundTasks).toBe(1)

    // TUI guard: clicking close or running /reload while backgroundTasks > 0 opens a confirmation dialog
    const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
    const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
    const ui = await testRender(() => <App cwd="/tmp" harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
      { width: 100, height: 24, kittyKeyboard: true })
    try {
      await ui.renderOnce()
      await ui.mockInput.typeText('/reload')
      ui.mockInput.pressEnter()
      await ui.renderOnce()
      expect(ui.captureCharFrame()).toContain('当前会话有未结束的后台任务')
      // Confirm first choice: reconnect while preserving process group
      ui.mockInput.pressEnter()
      await Bun.sleep(20)
      expect(closeCalls.at(-1)?.preserveGroup).toBe(true)
    } finally {
      ui.renderer.destroy()
      commands.mockRestore()
      refresh.mockRestore()
    }
  } finally {
    tab.close()
    if (prev == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prev
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(root, { recursive: true, force: true })
  }
})

test('AGY unlocks normal Enter when only background tasks remain and resets timer/pending on handoff (#14, #20)', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'deck-agy-bg-'))
  const prev = process.env.AGY_APP_DATA_DIR
  const prevCache = process.env.XDG_CACHE_HOME
  process.env.AGY_APP_DATA_DIR = root
  process.env.XDG_CACHE_HOME = root
  const id = 'agy-bg-1'
  const logDir = join(root, 'brain', id, '.system_generated', 'logs')
  const logFile = join(logDir, 'transcript.jsonl')
  mkdirSync(logDir, { recursive: true })
  writeFileSync(logFile, JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'init' }) + '\n')

  const pendingPrompts = new Map<string, (p: Payload) => void>()
  const sentPrompts: string[] = []
  let activePromptCalls = 0
  let quotaSteps = 0

  const tab = new Session('agy', '/tmp')
  tab.transcriptGraceMs = 0
  tab.onQuotaStep = () => { quotaSteps++ }
  tab.acquire = () => ({
    onEvent: () => {},
    onRequest: () => undefined,
    onExit: () => {},
    init: async () => ({}),
    notify: () => {},
    close: () => {},
    call: async (method: string, params: Payload, _timeout?: number, supersedeKey?: string) => {
      if (method === 'session/load') return { sessionId: id }
      if (method === 'session/prompt') {
        const text = params.prompt?.[0]?.text ?? ''
        sentPrompts.push(text)
        if (supersedeKey && pendingPrompts.has(supersedeKey)) {
          pendingPrompts.get(supersedeKey)!({ superseded: true })
          pendingPrompts.delete(supersedeKey)
        }
        activePromptCalls++
        try {
          return await new Promise<Payload>(resolve => {
            pendingPrompts.set(supersedeKey ?? String(sentPrompts.length), resolve)
          })
        } finally { activePromptCalls-- }
      }
      return {}
    },
  }) as any

  try {
    tab.state.id = id
    await tab.resume()

    // Start turn 1 that launches a background task and finishes replying while session/prompt stays open
    const turn1 = tab.send('start background job')
    await Bun.sleep(10)
    expect(tab.state.phase).toBe('生成中')
    tab.state.generationStartedAt = Date.now() - 120_000
    const oldStartedAt = tab.state.generationStartedAt

    tab.event('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: '$ train.py', status: 'in_progress' } })
    tab.event('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '任务已在后台启动' } } })

    writeFileSync(logFile, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'init' }),
      JSON.stringify({ step_index: 2, type: 'USER_INPUT', status: 'DONE', content: 'start background job' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: agy-bg-1/task-1' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', content: '任务已在后台启动' }),
    ].join('\n') + '\n')

    tab.handleTranscriptChange()
    expect(tab.state.phase).toBe('')
    expect(tab.state.backgroundTasks).toBe(1)
    expect(quotaSteps).toBeGreaterThanOrEqual(1)

    // Normal send() while backgroundTasks > 0 sends immediately via handoff (does not queue),
    // resets generationStartedAt, and resolves superseded turn1 without leaking pending prompts (#14, #20)
    const turn2 = tab.send('follow up question')
    await Bun.sleep(10)
    expect(sentPrompts).toEqual(['start background job', 'follow up question'])
    expect(tab.state.queued).toHaveLength(0)
    expect(tab.state.phase).toBe('生成中')
    expect(tab.state.generationStartedAt).toBeGreaterThan(oldStartedAt)
    // Turn 1's superseded promise settles cleanly instead of hanging forever
    await turn1
    expect(activePromptCalls).toBe(1)

    // Explicit steer() handoff also resets generationStartedAt and settles turn 2
    tab.state.generationStartedAt = Date.now() - 60_000
    const turn2Started = tab.state.generationStartedAt
    const turn3 = tab.steer('urgent steer')
    await Bun.sleep(10)
    expect(sentPrompts).toEqual(['start background job', 'follow up question', 'urgent steer'])
    expect(tab.state.generationStartedAt).toBeGreaterThan(turn2Started)
    await turn2
    expect(activePromptCalls).toBe(1)

    // Complete turn 3 -> clears backgroundTasks
    pendingPrompts.get('session/prompt')?.({ stopReason: 'end_turn' })
    await turn3
    expect(tab.state.phase).toBe('')
    expect(tab.state.backgroundTasks).toBe(0)
  } finally {
    pendingPrompts.get('session/prompt')?.({ stopReason: 'cancelled' })
    tab.close()
    if (prev == null) delete process.env.AGY_APP_DATA_DIR
    else process.env.AGY_APP_DATA_DIR = prev
    if (prevCache == null) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = prevCache
    rmSync(root, { recursive: true, force: true })
  }
})

test('narrow-pane footer truncates mixed CJK generationStatus cleanly by display width (#15)', async () => {
  const { formatGenerationStatus, truncateDisplayWidth } = await import('../src/app')

  const clipped = truncateDisplayWidth('⠴ 等待工具中 (21m)', 11)
  expect(Bun.stringWidth(clipped)).toBeLessThanOrEqual(11)
  expect(clipped.endsWith('…')).toBe(true)
  expect(clipped).not.toContain('sc')

  const wide = formatGenerationStatus({ spinner: '⠴', label: '等待工具中 (21m)', elapsed: '21m 5s', stop: '双击 esc 停止', maxWidth: 60 })
  expect(wide).toBe('⠴ 等待工具中 (21m) · 21m 5s · 双击 esc 停止')

  const medium = formatGenerationStatus({ spinner: '⠴', label: '等待工具中 (21m)', elapsed: '21m 5s', stop: '双击 esc 停止', maxWidth: 30 })
  expect(medium).toBe('⠴ 等待工具中 (21m) · 21m 5s')
  expect(medium).not.toContain('双击 esc 停止')

  const narrow = formatGenerationStatus({ spinner: '⠴', label: '等待工具中 (21m)', elapsed: '21m 5s', stop: '双击 esc 停止', maxWidth: 14 })
  expect(Bun.stringWidth(narrow)).toBeLessThanOrEqual(14)
  expect(narrow).not.toContain('sc 停止')

  const tab = new Session('agy', process.cwd())
  tab.state.phase = '生成中'
  tab.state.phaseHint = '等待工具中 (21m)'
  tab.state.generationStartedAt = Date.now() - 21 * 60_000
  tab.state.usage = '476,371 / 1,048,576'
  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={process.cwd()} harness="agy" workspace={{ tabs: [tab], active: 0, sidebar: false }} />,
    { width: 80, height: 20, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain('476,371 / 1,048,576')
    expect(frame).not.toContain('sc 停止')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
    tab.close()
  }
})

test('service mode allows closing a running tab by detaching without stopping the hosted task', async () => {
  const { RemoteSession } = await import('../src/service-client')
  const calls: string[] = []
  const fakeClient = {
    tabs: new Map<string, any>(),
    serverVersion: '0.2.1',
    call: async (op: string) => { calls.push(op); return {} },
    close: () => {},
  } as any

  const tab1 = new RemoteSession(fakeClient, 'agy', process.cwd())
  tab1.state.id = 'hosted-train-1'
  tab1.state.title = 'Training Job'
  tab1.state.phase = '生成中'
  fakeClient.tabs.set(tab1.serviceKey!, tab1)

  const tab2 = new RemoteSession(fakeClient, 'agy', process.cwd())
  tab2.state.id = 'hosted-idle-2'
  tab2.state.title = 'Other Tab'
  fakeClient.tabs.set(tab2.serviceKey!, tab2)

  const commands = spyOn(Session.prototype, 'loadCommands').mockResolvedValue(undefined)
  const refresh = spyOn(Catalog.prototype, 'refresh').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={process.cwd()} harness="agy" service={fakeClient}
    workspace={{ tabs: [tab1, tab2], active: 0, sidebar: false }} />,
    { width: 100, height: 22, kittyKeyboard: true })
  try {
    await ui.renderOnce()
    // Close the running tab via /close — should detach (release) without blocking or calling stop
    await ui.mockInput.typeText('/close')
    ui.mockInput.pressEnter()
    await Bun.sleep(20)
    await ui.renderOnce()
    expect(calls).toContain('release')
    expect(calls).not.toContain('stop')
    const frame = ui.captureCharFrame()
    expect(frame).toContain('任务仍在后台继续运行')
    expect(frame).toContain('Other Tab')
  } finally {
    ui.renderer.destroy()
    commands.mockRestore()
    refresh.mockRestore()
  }
})
