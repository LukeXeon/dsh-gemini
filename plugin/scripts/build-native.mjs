import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')
const repoRoot = resolve(pluginDir, '..')

execFileSync('cargo', ['build', '-p', 'dsh-gemini-xpc-napi', '--release'], {
  cwd: repoRoot,
  stdio: 'inherit',
})

const dylibPath = join(repoRoot, 'target', 'release', 'libdsh_gemini_xpc_napi.dylib')
if (!existsSync(dylibPath)) {
  throw new Error(`Expected N-API dylib not found at ${dylibPath}`)
}

const outDir = join(pluginDir, 'native')
mkdirSync(outDir, { recursive: true })
const targetPath = join(outDir, 'dsh-gemini-xpc.node')
const tmpPath = join(outDir, `.dsh-gemini-xpc.node.tmp.${process.pid}`)

try {
  // Atomic copy + rename avoids SIGBUS if a live `dsh web` process currently mmaps the `.node` binary.
  copyFileSync(dylibPath, tmpPath)
  renameSync(tmpPath, targetPath)
} catch (err) {
  try {
    unlinkSync(tmpPath)
  } catch {
    // ignore cleanup errors
  }
  throw err
}
