import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testRender } from '@opentui/solid'
import { App } from '../src/app'
import * as side from '../src/adapters/side-question'
import * as manage from '../src/manage'
import * as openCode from '../src/opencode-api'
import { Session } from '../src/session'

test('/btw stays local during generation, survives tab switches and dismisses before main Esc', async () => {
  const tab = new Session('opencode', process.cwd()), other = new Session('codex', process.cwd())
  const reply = Promise.withResolvers<{ data: { text: string } }>()
  const deliveries: unknown[] = []
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValue(async (path, body) => {
    deliveries.push([path, body])
    return reply.promise
  })
  const events = spyOn(openCode, 'watchQuotaEvents').mockResolvedValue(undefined)
  const load = spyOn(tab, 'loadCommands').mockResolvedValue(undefined)
  const ui = await testRender(() => <App cwd={tab.cwd} harness="opencode" workspace={{ tabs: [tab, other], active: 0, sidebar: false }} />,
    { width: 92, height: 26, kittyKeyboard: true })
  const k = ui.mockInput, frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  try {
    tab.state.id = 'ses_main'
    tab.state.phase = '生成中'
    tab.state.messages.push({ kind: 'user', text: 'main' })
    await tab.enqueue('later')
    await frame()
    await k.typeText('/btw')
    expect(await frame()).toContain('临时提问')
    k.pressEnter()
    await k.typeText('why?'); k.pressEnter()
    expect(await frame()).toContain('/btw · 回答中')
    expect(deliveries).toHaveLength(1)
    const [path, body] = deliveries[0] as [string, { prompt: string }]
    expect(path).toBe('session/ses_main/generate')
    expect(body.prompt).toContain('Do not call any tools')
    expect(body.prompt).toContain('why?')
    await k.typeText('draft')
    k.pressKey('j', { meta: true })
    reply.resolve({ data: { text: 'only here' } })
    expect(await frame()).not.toContain('only here')
    k.pressKey('j', { meta: true })
    expect(await frame()).toContain('only here')
    k.pressKey('ESCAPE')
    expect(await frame()).not.toContain('only here')
    expect(tab.state.draft).toBe('draft')
    expect(tab.state.phase).toBe('生成中')
    expect(tab.state.queued.map(q => q.text)).toEqual(['later'])
    expect(tab.state.messages.map(m => m.text)).toEqual(['main'])
  } finally { ui.renderer.destroy(); api.mockRestore(); events.mockRestore(); load.mockRestore() }
})

test('late /btw responses cannot replace a newer error or enter the transcript', async () => {
  const tab = new Session('opencode', process.cwd())
  const reply = Promise.withResolvers<{ data: { text: string } }>()
  const api = spyOn(openCode, 'openCodeAPI').mockResolvedValueOnce(async () => reply.promise).mockRejectedValueOnce(Error('offline'))
  try {
    const first = tab.askSide('first')
    tab.dismissSide()
    expect(api.mock.calls[0][0].aborted).toBe(true)
    await tab.askSide('second')
    reply.resolve({ data: { text: 'late' } })
    await first
    expect(tab.btw.answer).toBe('')
    expect(tab.btw.error).toContain('offline')
    expect(tab.state.messages).toHaveLength(0)
  } finally { api.mockRestore(); tab.close() }
})

test('Codex and AGY side invocations get recent context and the selected model without resuming the main session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-btw-'))
  const run = side.runSideCLI
  const cli = spyOn(side, 'runSideCLI').mockImplementation((ctx, [name, ...args], input, signal) =>
    run(ctx, [join(dir, name), ...args], input, signal))
  try {
    for (const harness of ['codex', 'agy'] as const) {
      writeFileSync(join(dir, harness), `#!${process.execPath}
const raw = await Bun.stdin.text(), args = process.argv.slice(2)
const agy = args.includes('--input-format')
const response = JSON.stringify({ args, prompt: agy ? JSON.parse(raw).message.content : raw })
console.log(agy ? JSON.stringify({event:'result', result:{status:'SUCCESS', response}}) : response)`, { mode: 0o700 })
      const tab = new Session(harness, dir)
      tab.state.id = 'main-id'; tab.state.model = 'model-a'; tab.state.phase = '生成中'
      tab.state.messages.push({ kind: 'assistant', text: 'context', thoughts: [{ text: 'hidden' }] })
      await tab.enqueue('queued-prompt')
      await tab.askSide('why?')
      expect(tab.btw.error).toBe('')
      const { args, prompt } = JSON.parse(tab.btw.answer)
      expect(args).toContain('model-a')
      expect(args).not.toContain('main-id')
      expect(args).toContain(harness === 'agy' ? 'plan' : '--ephemeral')
      expect(prompt).toContain('context')
      expect(prompt).toContain('why?')
      expect(prompt).not.toMatch(/hidden|queued-prompt/)
      expect(tab.state.messages).toHaveLength(1)
      tab.close()
    }
  } finally { cli.mockRestore(); rmSync(dir, { recursive: true, force: true }) }
})

test('AGY /btw auto-deletes temporary conversation IDs, skips main session ID, and ignores non-JSON lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-btw-clean-'))
  const run = side.runSideCLI
  const cli = spyOn(side, 'runSideCLI').mockImplementation((ctx, [name, ...args], input, signal) =>
    run(ctx, [join(dir, name), ...args], input, signal))
  const deleted: string[] = []
  const del = spyOn(manage, 'deleteSession').mockImplementation(async entry => { deleted.push(`${entry.harness}:${entry.id}`) })
  const mainId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const tempId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  try {
    const idFile = join(dir, 'side-id')
    writeFileSync(join(dir, 'agy'), `#!${process.execPath}
import { readFileSync } from 'node:fs'
console.log('non-json warning line')
console.log(JSON.stringify({ event: 'init', session_id: readFileSync(${JSON.stringify(idFile)}, 'utf8').trim() }))
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'side answer' } }))
console.log('trailing notice')`, { mode: 0o700 })

    const tab = new Session('agy', dir)
    tab.state.id = mainId
    writeFileSync(idFile, tempId)
    await tab.askSide('quick check')
    expect(tab.btw.error).toBe('')
    expect(tab.btw.answer).toBe('side answer')
    expect(deleted).toEqual([`agy:${tempId}`])

    // Must never delete the active main session even if emitted
    deleted.length = 0
    writeFileSync(idFile, mainId)
    await tab.askSide('same id guard')
    expect(deleted).toEqual([])
    tab.close()
  } finally {
    del.mockRestore()
    cli.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
