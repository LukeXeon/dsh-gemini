// Both Git dependency preparation and local builds start here. Build assets
// before compiling Tauri so that the packaged daemon embeds the same UI.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../../', import.meta.url))
const web = join(root, 'crates/daemon/web')
const run = (file, args, cwd = root) => execFileSync(file, args, { cwd, stdio: 'inherit' })

if (process.platform !== 'darwin') throw new Error('DeepGemini requires macOS')
if (!existsSync(join(web, 'node_modules/.bin/vite'))) {
  run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], web)
}
run('tsc', ['-p', 'plugin/tsconfig.json'])
run(process.execPath, ['plugin/scripts/sync-web-ui.mjs'])
run(process.execPath, ['plugin/scripts/build-native.mjs'])
