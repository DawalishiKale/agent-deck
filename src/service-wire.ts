import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Socket } from 'node:net'
import { createInterface } from 'node:readline'
import type { Harness, Payload } from './rpc'
import type { Photo } from './images'
import { deferredPhoto, type Message } from './session'

export const protocol = 1
export function endpoint() {
  const uid = process.getuid!()
  const root = process.env.XDG_RUNTIME_DIR || `/tmp/agent-deck-${uid}`
  const dir = join(root, 'agent-deck')
  for (const path of [root, dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077)) throw Error(`Deck 需要私有运行目录：${path}`)
  }
  return join(dir, 'service.sock')
}

export type Target = { key: string; harness: Harness; cwd: string; id: string; title: string }
export type Operation = 'resume' | 'reload' | 'send' | 'enqueue' | 'steer' | 'steerQueued' | 'unqueue' | 'stop' | 'options' | 'select' | 'compact' | 'rewind' | 'redo' | 'loadCommands' | 'rename'
export type Command = Operation | 'status' | 'shutdown' | 'release' | 'list' | 'delete' | 'quota'
export type Request = { seq: number; command: Command; target?: Target; data: Payload }

// Keep the native lazy image path: historical screenshots cross IPC as base64, not decoded pixels.
export function encodePhoto({ bytes, name, mime, width, height }: Photo) {
  return { name, mime, width, height, data: Buffer.from(bytes).toString('base64') }
}
export function decodePhoto({ data, ...info }: ReturnType<typeof encodePhoto>): Photo {
  return { ...info, bytes: Buffer.from(data, 'base64') }
}
export function encodeMessage({ images, historyImages, ...m }: Message) {
  return { ...m, images: images?.map(encodePhoto), historyImages: historyImages?.map(load => load.encoded()) }
}
export function decodeMessage({ images, historyImages, ...m }: ReturnType<typeof encodeMessage>): Message {
  return { ...m, images: images?.map(decodePhoto), historyImages: historyImages?.map(deferredPhoto) }
}

export function receive(socket: Socket, onFrame: (data: Payload) => void) {
  const reader = createInterface({ input: socket, crlfDelay: Infinity })
  reader.on('error', () => socket.destroy())
  reader.on('line', line => {
    try { onFrame(JSON.parse(line)) } catch { socket.destroy() }
  })
  socket.on('error', () => socket.destroy())
}

export function write(socket: Socket, data: object) {
  if (socket.destroyed || socket.writableEnded) return
  if (socket.writableLength > 128 * 1024 * 1024) { socket.destroy(); return }
  socket.write(JSON.stringify(data) + '\n')
}
