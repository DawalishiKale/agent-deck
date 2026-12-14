#!/usr/bin/env bun
import { mkdir, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createSolidTransformPlugin } from '@opentui/solid/bun-plugin'
import pkg from '../package.json'

const root = resolve(import.meta.dir, '..')
process.chdir(root)

const args = process.argv.slice(2)
const arg = (prefix: string) => args.find(a => a.startsWith(prefix))?.slice(prefix.length)
const version = (arg('--version=') ?? pkg.version).replace(/^v/, '')
const arch = (arg('--arch=') ?? (process.arch === 'arm64' ? 'arm64' : 'x64')) as 'x64' | 'arm64'
const libc = (arg('--libc=') ?? 'glibc') as 'glibc' | 'musl'
const target = (arg('--target=') ?? `bun-linux-${arch}${libc === 'musl' ? '-musl' : ''}`) as Bun.Build.CompileTarget
const outdir = resolve(root, arg('--outdir=') ?? 'dist')
const outfile = resolve(outdir, arg('--outfile=') ?? 'deck')
const archive = args.includes('--archive')

await mkdir(dirname(outfile), { recursive: true })
await rm(outfile, { force: true })

console.log(`Building agent-deck v${version} (${target}) -> ${outfile}`)

const result = await Bun.build({
  entrypoints: ['./src/main.tsx'],
  tsconfig: './tsconfig.json',
  plugins: [createSolidTransformPlugin()],
  format: 'esm',
  minify: true,
  bytecode: true,
  compile: {
    autoloadBunfig: false,
    autoloadDotenv: false,
    autoloadTsconfig: false,
    autoloadPackageJson: false,
    target,
    outfile,
    execArgv: ['--smol', '--use-system-ca', '--no-warnings', '--'],
  },
  define: {
    'process.env.OPENTUI_LIBC': JSON.stringify(libc),
  },
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

const sizeMB = ((await Bun.file(outfile).size) / (1024 * 1024)).toFixed(1)
console.log(`Built ${outfile} (${sizeMB} MB)`)

if (archive) {
  const suffix = libc === 'musl' ? `linux-${arch}-musl` : `linux-${arch}`
  const tarball = join(outdir, `agent-deck-v${version}-${suffix}.tar.gz`)
  const proc = Bun.spawn(['tar', '-czf', tarball, '-C', dirname(outfile), 'deck'], { stdout: 'inherit', stderr: 'inherit' })
  if ((await proc.exited) !== 0) process.exit(1)
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(await Bun.file(tarball).bytes())
  const sha = hasher.digest('hex')
  console.log(`Archive: ${tarball}`)
  console.log(`SHA256:  ${sha}`)
}
