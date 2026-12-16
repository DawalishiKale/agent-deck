import { decodePasteBytes, imageInfo } from '@opentui/core'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expand } from './history'
import type { Payload } from './rpc'

export type Photo = { bytes: Uint8Array; mime: string; name: string; width: number; height: number }
const maxSize = 20 * 1024 * 1024
const formats = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

export function photo(bytes: Uint8Array, name = '剪贴板'): Photo {
  if (bytes.length > maxSize) throw Error('单张图片不能超过 20 MB')
  try {
    const { width, height, format } = imageInfo(bytes)
    if (width * height <= 40000000) return { bytes, mime: 'image/' + format, name, width, height }
  } catch { throw Error('图片无法读取，支持 PNG、JPEG、WebP 和 GIF') }
  throw Error('图片尺寸过大，请先缩小图片')
}

export function fromBlock(block: Payload): Photo | undefined {
  const data = block.data ?? block.url
  if (typeof data !== 'string' || (!block.data && !data.startsWith('data:image/'))) return
  const raw = data.replace(/^data:image\/[\w.+-]+;base64,/, '')
  if (raw.length > Math.ceil(maxSize / 3) * 4) return
  try { return photo(Buffer.from(raw, 'base64'), '图片') } catch { return }
}

// Decoding old screenshots on the RPC reader can stall typing for hundreds of ms.
export function deferredPhoto(data: string) {
  let cached: Photo | undefined
  const load = () => {
    if (data) { cached = fromBlock({ data }); data = '' }
    return cached
  }
  load.encoded = () => data || (cached ? Buffer.from(cached.bytes).toString('base64') : '')
  return load
}

export function deferredPhotoFile(path: string) {
  let cached: Photo | undefined
  let failed = false
  const load = () => {
    if (!cached && !failed) {
      try { cached = photo(new Uint8Array(readFileSync(path)), basename(path)) }
      catch { failed = true }
    }
    return cached
  }
  load.encoded = () => {
    if (cached) return Buffer.from(cached.bytes).toString('base64')
    try { return readFileSync(path).toString('base64') } catch { return '' }
  }
  return load
}

export function imageBlock(image: Photo, codex: boolean) {
  const data = Buffer.from(image.bytes).toString('base64')
  return codex ? { type: 'image', url: `data:${image.mime};base64,${data}` }
    : { type: 'image', mimeType: image.mime, data }
}

// Accept file-manager URIs and terminal shell-quoted paths, never evaluate shell input.
export function imagePaths(text: string) {
  const paths = text.trim().split(/(?:\r?\n|(?<=['"])\s+(?=['"])|(?<=\.(?:png|jpe?g|gif|webp))\s+(?=\/|file:\/\/))/i)
    .map(p => p.replace(/^(['"])(.*)\1$/, '$2').replace(/\\([ ()'"\\])/g, '$1'))
  return paths.every(p => /^(?:file:\/\/|\/|~\/|\.\.?\/).+\.(?:png|jpe?g|gif|webp)$/i.test(p)) ? paths : []
}

export async function readPhoto(cwd: string, path: string) {
  const file = Bun.file(path.startsWith('file://') ? fileURLToPath(path) : expand(cwd, path))
  if (!(await file.exists())) throw Error(`图片不存在：${path}`)
  if (file.size > maxSize) throw Error('单张图片不能超过 20 MB')
  return photo(await file.bytes(), basename(file.name ?? path))
}

export async function readClipboard() {
  if (process.env.WAYLAND_DISPLAY && Bun.which('wl-paste')) {
    async function get(args: string[]) {
      const proc = Bun.spawn(['wl-paste', ...args], { stdout: 'pipe', stderr: 'ignore', timeout: 4000 })
      const data = await new Response(proc.stdout).bytes()
      if (await proc.exited) throw Error('无法读取剪贴板')
      return data
    }
    const targets = decodePasteBytes(await get(['--list-types'])).split(/\s+/)
    const type = formats.find(t => targets.includes(t))
    if (type) return photo(await get(['--type', type]))
    const textType = targets.includes('text/uri-list') ? 'text/uri-list'
      : targets.includes('text/plain;charset=utf-8') ? 'text/plain;charset=utf-8' : 'text/plain'
    return decodePasteBytes(await get(['--no-newline', '--type', textType]))
  }
  if (!process.env.DISPLAY || !Bun.which('xclip')) throw Error('无法读取桌面剪贴板，请安装 wl-clipboard 或 xclip，或使用 /image 路径')
  async function get(target: string) {
    const proc = Bun.spawn(['xclip', '-selection', 'clipboard', '-o', '-target', target], {
      stdout: 'pipe', stderr: 'ignore', timeout: 4000,
    })
    const data = await new Response(proc.stdout).bytes()
    if (await proc.exited) throw Error('无法读取剪贴板')
    return data
  }
  const targets = decodePasteBytes(await get('TARGETS')).split(/\s+/)
  const type = formats.find(t => targets.includes(t))
  if (type) return photo(await get(type))
  return decodePasteBytes(await get(targets.includes('text/uri-list') ? 'text/uri-list' : 'UTF8_STRING'))
}
