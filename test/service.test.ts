import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discover, ensure, manageService, RemoteSession, type DeckClient } from '../src/service-client'
import { endpoint } from '../src/service-wire'
import { restoreLast, saveLast } from '../src/restart'
import pkg from '../package.json'

// A deliberately unfinished native turn. Resuming it through a second CLI
// process would lose the message and the ability to cancel the original turn.
const fixture = `#!${process.execPath}
import { createInterface } from 'node:readline'
const emit = frame => console.log(JSON.stringify(frame))
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (id == null) continue
  const turn = { id: 'turn' }, threadId = 'test-id'
  if (method === 'thread/start') emit({ id, result: { thread: {id:threadId}, model:'fixture', sandbox:{type:'dangerFullAccess'}, approvalPolicy:'never' } })
  else if (method === 'turn/start') {
    emit({method:'turn/started',params:{threadId,turn}})
    emit({method:'item/agentMessage/delta',params:{threadId,itemId:'m',delta:'流式片段'}})
    emit({id,result:{turn}})
  } else if (method === 'turn/interrupt' && params.turnId === turn.id) {
    emit({method:'turn/completed',params:{threadId,turn:{...turn,status:'interrupted'}}})
    emit({id,result:{}})
  } else emit({ id, result:{data:[],marketplaces:[]} })
}`

test('one execution survives disconnect; independent viewers rejoin, protect drafts and cancel the same turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-host-'))
  const saved = { XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, PATH: process.env.PATH }
  const clients: DeckClient[] = []
  try {
    writeFileSync(join(dir, 'codex'), fixture, { mode: 0o700 })
    Object.assign(process.env, { XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir, PATH: `${dir}:${saved.PATH}` })
    expect(await discover()).toBeUndefined()
    const a = await ensure(); clients.push(a)
    expect(statSync(endpoint()).mode & 0o777).toBe(0o600)
    const tab = new RemoteSession(a, 'codex', dir)
    await tab.send('测试')
    expect(tab.state.phase).toBe('生成中')
    const startedAt = tab.state.generationStartedAt
    expect(startedAt).toBeGreaterThan(0)
    const pid = (await a.status()).pid
    tab.state.draft = '待发草稿'
    saveLast({ tabs: [tab], active: 0, sidebar: false })
    a.close()
    const b = await ensure(); clients.push(b)
    expect((await b.status()).pid).toBe(pid)
    expect((await b.status()).active).toBe(1)
    await expect(b.call('shutdown')).rejects.toThrow('任务')
    const viewer = new RemoteSession(b, 'codex', dir)
    viewer.state.id = tab.state.id
    await viewer.resume()
    expect(viewer.state.generationStartedAt).toBe(startedAt)
    expect(viewer.state.messages.map(m => m.text)).toEqual(['测试', '流式片段'])
    expect(viewer.state.draft).toBe('')
    saveLast({ tabs: [viewer], active: 0, sidebar: true })
    expect((await restoreLast())?.tabs[0].state.draft).toBe('待发草稿')
    viewer.stop()
    const deadline = Date.now() + 2000
    while (viewer.state.phase && Date.now() < deadline) await Bun.sleep(10)
    expect(viewer.state.messages.at(-1)?.text).toBe('已中断')
    expect(viewer.state.generationStartedAt).toBe(0)
    const st = await b.status()
    expect(st.active).toBe(0)
    expect(st.version).toBe(pkg.version)
    expect(b.serverVersion).toBe(pkg.version)
  } finally {
    const service = process.env.XDG_RUNTIME_DIR === dir ? await discover().catch(() => undefined) : undefined
    if (service) {
      const status = await service.status()
      if (status.active) process.kill(status.pid, 'SIGTERM')
      else await service.call('shutdown')
      service.close()
    }
    for (const client of clients) client.close()
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)

test('deck service restart handles ECONNRESET and shutdown handover cleanly across repeated restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deck-restart-'))
  const saved = { XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
  try {
    Object.assign(process.env, { XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir })
    const first = await ensure()
    const pid1 = (await first.status()).pid
    first.close()

    await manageService('restart')
    const second = await discover()
    expect(second).toBeDefined()
    const pid2 = (await second!.status()).pid
    expect(pid2).not.toBe(pid1)
    second!.close()

    await manageService('restart')
    const third = await discover()
    expect(third).toBeDefined()
    const pid3 = (await third!.status()).pid
    expect(pid3).not.toBe(pid2)
    third!.close()
  } finally {
    const service = process.env.XDG_RUNTIME_DIR === dir ? await discover().catch(() => undefined) : undefined
    if (service) {
      await service.call('shutdown').catch(() => {})
      service.close()
    }
    for (const [name, value] of Object.entries(saved)) {
      if (value == null) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}, 15000)
