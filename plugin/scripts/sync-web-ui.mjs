import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginDir = resolve(__dirname, '..')
const repoRoot = resolve(pluginDir, '..')
const webDir = join(repoRoot, 'crates', 'daemon', 'web')
const webDistDir = join(webDir, 'dist')
const targetDir = join(pluginDir, 'dist', 'web-ui')

if (!existsSync(join(webDir, 'package.json'))) {
  process.exit(0)
}

execFileSync('pnpm', ['build'], {
  cwd: webDir,
  stdio: 'inherit',
})

if (!existsSync(join(webDistDir, 'index.html'))) {
  throw new Error(`Expected built web UI at ${join(webDistDir, 'index.html')}`)
}

rmSync(targetDir, { recursive: true, force: true })
mkdirSync(dirname(targetDir), { recursive: true })
cpSync(webDistDir, targetDir, { recursive: true })
