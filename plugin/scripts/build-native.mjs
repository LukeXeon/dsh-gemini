import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const outDir = join(root, 'plugin/native')
const target = resolve(root, process.env.CARGO_TARGET_DIR || 'target')
execFileSync('cargo', ['build', '--locked', '--release', '--target-dir', target,
  '-p', 'deepgemini-xpc-napi', '-p', 'deepgemini-daemon', '-p', 'deepgemini-relay',
], { cwd: root, stdio: 'inherit' })

mkdirSync(outDir, { recursive: true })
for (const [source, artifact] of [
  ['libdeepgemini_xpc_napi.dylib', 'deepgemini-xpc.node'],
  ['deepgemini-daemon', 'deepgemini-daemon'],
  ['deepgemini-relay', 'deepgemini-relay'],
]) {
  // Never truncate a live mmap when a development installation is linked.
  const stage = join(outDir, '.' + artifact + '.tmp.' + process.pid)
  try {
    copyFileSync(join(target, 'release', source), stage)
    renameSync(stage, join(outDir, artifact))
  } finally {
    rmSync(stage, { force: true })
  }
}
