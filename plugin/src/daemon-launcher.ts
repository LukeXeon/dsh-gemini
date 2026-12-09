import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface DaemonLaunchOptions {
  daemonUrl: string
  daemonAppPath?: string
  timeoutMs?: number
  logger?: {
    info(message: string): void
    warn(message: string): void
  }
}

export interface DaemonLaunchResult {
  online: boolean
  started: boolean
  target?: string
}

async function probeHealth(daemonUrl: string, timeoutMs = 600): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${daemonUrl}/health`, { signal: controller.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function resolveCandidateTargets(configuredAppPath?: string): Array<{ kind: 'app' | 'bin'; path: string }> {
  const targets: Array<{ kind: 'app' | 'bin'; path: string }> = []
  const seen = new Set<string>()
  const add = (kind: 'app' | 'bin', p: string | undefined) => {
    if (!p) return
    const abs = resolve(p)
    if (seen.has(abs)) return
    seen.add(abs)
    if (existsSync(abs)) {
      targets.push({ kind, path: abs })
    }
  }

  // 1. Explicit user-configured .app path
  add('app', configuredAppPath)

  // 2. Standard installed macOS .app bundle locations (independent TCC identity);
  //    build-app.sh installs to /Applications unless DSH_GEMINI_APP_DIR points elsewhere.
  add('app', '/Applications/DSH Gemini.app')
  add('app', join(homedir(), 'Applications', 'DSH Gemini.app'))

  // 3. Repo-local build outputs (resolved relative to plugin/dist/daemon-launcher.js)
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolve(here, '..', '..')
    add('app', join(repoRoot, 'daemon', 'target', 'release', 'DSH Gemini.app'))
    add('bin', join(repoRoot, 'daemon', 'target', 'release', 'dsh-gemini-daemon'))
  } catch {
    // Ignore path resolution errors in synthetic test environments.
  }

  return targets
}

function spawnTarget(target: { kind: 'app' | 'bin'; path: string }): void {
  if (target.kind === 'app') {
    // Launch via LaunchServices (`open -g -j -a`) so macOS attributes TCC Accessibility
    // permissions to the standalone .app bundle rather than inheriting Node/Terminal.
    const child = spawn(
      '/usr/bin/open',
      ['-g', '-j', '-a', target.path, '--args', '--background'],
      { detached: true, stdio: 'ignore' },
    )
    child.unref()
    return
  }

  const child = spawn(target.path, ['--background'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, DSH_GEMINI_BACKGROUND: '1' },
  })
  child.unref()
}

/**
 * Ensures `dsh-gemini-daemon` (preferably the standalone `DSH Gemini.app`) is running.
 * Idempotent: returns immediately if `/health` is already reachable.
 */
export async function ensureDaemonRunning(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  const baseUrl = options.daemonUrl.replace(/\/+$/, '')
  if (await probeHealth(baseUrl)) {
    return { online: true, started: false }
  }

  const candidates = resolveCandidateTargets(options.daemonAppPath)
  const target = candidates[0]
  if (!target) {
    options.logger?.warn(
      'dsh-gemini daemon is offline and no DSH Gemini.app or daemon binary was found; run ./scripts/build-app.sh first.',
    )
    return { online: false, started: false }
  }

  options.logger?.info(`dsh-gemini auto-starting daemon (${target.kind}): ${target.path}`)
  try {
    spawnTarget(target)
  } catch (err: unknown) {
    options.logger?.warn(`dsh-gemini failed to launch daemon: ${String(err)}`)
    return { online: false, started: false, target: target.path }
  }

  const deadline = Date.now() + (options.timeoutMs ?? 12_000)
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300))
    if (await probeHealth(baseUrl, 800)) {
      options.logger?.info(`dsh-gemini daemon is online at ${baseUrl}`)
      return { online: true, started: true, target: target.path }
    }
  }

  options.logger?.warn(`dsh-gemini launched ${target.path} but ${baseUrl}/health did not respond in time`)
  return { online: false, started: true, target: target.path }
}
