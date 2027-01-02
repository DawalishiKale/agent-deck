import { createServer, type Socket } from 'node:net'
import { chmodSync, lstatSync, unlinkSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { Catalog, directory } from './history'
import { deleteSession } from './manage'
import { Quota } from './quota'
import { harnesses, type Harness } from './rpc'
import { HostedSession } from './service-session'
import { endpoint, protocol, receive, write, type Request, type Target } from './service-wire'
import pkg from '../package.json'

export function startServiceHost() {
  // The launcher holds an exclusive flock across exec. Only its owner can replace a stale socket.
  const path = endpoint()
  const old = lstatSync(path, { throwIfNoEntry: false })
  if (old) {
    if (!old.isSocket() || old.uid !== process.getuid!()) throw Error('服务地址已被占用')
    unlinkSync(path)
  }
  const catalogs = new Map(harnesses.map(h => [h, new Catalog(h, () => {})]))
  const accounts = { codex: new Quota('codex'), agy: new Quota('agy'), credits: new Quota('credits') }
  const sessions = new Set<HostedSession>()
  const keys = new Map<string, HostedSession>()
  const deleting = new Set<string>()
  const clients = new Set<Socket>()
  let stopping = false

function forget(session: HostedSession) {
  sessions.delete(session)
  for (const [key, value] of keys) if (value === session) keys.delete(key)
  session.close()
}
function native(h: Harness, id: string) {
  if (id) return [...sessions].find(({ tab }) => tab.harness === h && tab.state.id === id)
}
function bind(target: Target, socket: Socket) {
  const { harness, cwd, key, id } = target
  if (!harnesses.includes(harness) || !isAbsolute(cwd) || !directory(cwd) || !key) throw Error('会话目录或标识无效')
  if (id && deleting.has(`${harness}:${id}`)) throw Error('会话正在删除')
  let session = keys.get(key) ?? native(harness, id)
  if (session) {
    const { tab } = session
    if (tab.harness !== harness || tab.cwd !== cwd || (id && tab.state.id && tab.state.id !== id)) throw Error('会话目录或 ID 不一致')
  } else {
    session = new HostedSession(target, catalogs.get(harness)!, harness === 'opencode' ? undefined : accounts[harness])
    sessions.add(session)
  }
  keys.set(key, session)
  session.attach(socket, key)
  return session
}
function active() { return [...sessions].filter(s => s.tab.state.phase || s.tab.state.backgroundTasks > 0).length + deleting.size }

async function dispatch(socket: Socket, { command, target, data }: Request) {
  if (stopping) throw Error('服务正在停止')
  const h: Harness = data.harness
  switch (command) {
    case 'status': return { protocol, version: pkg.version, pid: process.pid, sessions: sessions.size, active: active(), clients: clients.size - 1 }
    case 'shutdown':
      if (active()) throw Error('有任务正在执行，请结束后再停止或重启服务')
      stopping = true
      return
    case 'list': {
      const catalog = catalogs.get(h)
      if (!catalog || !directory(data.cwd)) throw Error('无法查询该项目')
      await catalog.refresh(data.cwd)
      if (catalog.error) throw Error(catalog.error)
      return catalog.entries
    }
    case 'delete': {
      const { entry } = data, name = `${entry.harness}:${entry.id}`
      const owner = native(entry.harness, entry.id)
      if (deleting.has(name) || owner?.tab.state.phase || (owner?.tab.state.backgroundTasks ?? 0) > 0 || owner?.subscribers.size) throw Error('该会话正在运行或仍在其他终端打开')
      deleting.add(name)
      try {
        if (owner) forget(owner)
        await deleteSession(entry)
        await catalogs.get(entry.harness)!.forget(entry.id)
      } finally { deleting.delete(name) }
      return
    }
    case 'quota': {
      const source: keyof typeof accounts = data.source
      if (!Object.hasOwn(accounts, source)) throw Error('未知额度来源')
      const quota = accounts[source]
      await quota.refresh(data.cwd, data.reason, data.id)
      return quota.snapshot()
    }
    case 'release':
      if (target) keys.get(target.key)?.release(socket, target.key)
      return
    default: {
      if (!target) throw Error('缺少会话标识')
      const session = bind(target, socket)
      try { return await session.execute(command, data) }
      finally { session.flush(true) }
    }
  }
}

const server = createServer(socket => {
  clients.add(socket)
  socket.on('close', () => {
    clients.delete(socket)
    for (const session of sessions) session.release(socket)
  })
  receive(socket, frame => {
    const req = frame as Request
    void dispatch(socket, req).then(result => {
      write(socket, { seq: req.seq, result })
      if (req.command === 'shutdown') shutdown()
    }, error => write(socket, { seq: req.seq, error: error.message || String(error) }))
  })
})
const reaper = setInterval(() => {
  for (const session of sessions) {
    if (session.subscribers.size || session.tab.state.phase || session.tab.state.backgroundTasks > 0) continue
    const ttl = session.tab.state.id ? 30 * 60_000 : 60_000
    if (Date.now() - session.idleSince > ttl) forget(session)
  }
}, 30_000)
function shutdown() {
  stopping = true
  clearInterval(reaper)
  server.close()
  for (const socket of clients) socket.end()
  for (const session of sessions) forget(session)
  for (const catalog of catalogs.values()) catalog.close()
  for (const quota of Object.values(accounts)) quota.close()
  setTimeout(() => process.exit(0), 3000).unref()
}
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  server.listen(path, () => chmodSync(path, 0o600))
}

if (import.meta.main) startServiceHost()
