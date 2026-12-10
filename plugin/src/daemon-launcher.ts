import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DaemonClient } from './daemon-client.js'

const LAUNCH_AGENT_PLIST = join(homedir(), 'Library', 'LaunchAgents', 'io.dsh.gemini-daemon.plist')

export interface DaemonLaunchOptions {
  daemon: DaemonClient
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

async function probeHealth(daemon: DaemonClient, timeoutMs = 2_500): Promise<boolean> {
  try {
    await daemon.health(AbortSignal.timeout(timeoutMs))
    return true
  } catch {
    return false
  }
}

function runLaunchctl(args: string[], timeoutMs = 4_000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile('/bin/launchctl', args, { timeout: timeoutMs }, (err) => {
      resolvePromise(!err)
    })
  })
}

async function tryBootstrapLaunchAgent(daemon: DaemonClient): Promise<boolean> {
  if (!existsSync(LAUNCH_AGENT_PLIST)) return false
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid === undefined) return false
  await runLaunchctl(['bootstrap', `gui/${uid}`, LAUNCH_AGENT_PLIST])
  if (await probeHealth(daemon, 2_000)) {
    return true
  }
  await runLaunchctl(['kickstart', `gui/${uid}/io.dsh.gemini-daemon`])
  return await probeHealth(daemon, 2_500)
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

  add('app', configuredAppPath)
  add('app', '/Applications/DSH Gemini.app')
  add('app', join(homedir(), 'Applications', 'DSH Gemini.app'))

  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const repoRoot = resolve(here, '..', '..')
    add('bin', join(repoRoot, 'target', 'release', 'dsh-gemini-daemon'))
  } catch {
    // Ignore path resolution errors in synthetic test environments.
  }

  return targets
}

export function spawnTarget(
  target: { kind: 'app' | 'bin'; path: string },
  logger?: DaemonLaunchOptions['logger'],
): void {
  const child = target.kind === 'app'
    ? spawn(
      '/usr/bin/open',
      ['-g', '-j', '-a', target.path, '--args', '--background'],
      { detached: true, stdio: 'ignore' },
    )
    : spawn(target.path, ['--background'], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DSH_GEMINI_BACKGROUND: '1' },
    })
  child.on('error', (err: unknown) => {
    logger?.warn(`dsh-gemini failed to spawn daemon (${target.kind}: ${target.path}): ${String(err)}`)
  })
  child.unref()
}

/**
 * Ensures `dsh-gemini-daemon` is reachable over macOS XPC (`io.dsh.gemini-daemon.xpc`).
 * When the LaunchAgent is registered, the initial XPC `health` probe automatically triggers
 * launchd on-demand activation without manual process spawning or polling.
 */
export async function ensureDaemonRunning(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  if (await probeHealth(options.daemon, 2_500)) {
    return { online: true, started: false }
  }

  let launchedTarget: string | undefined
  if (await tryBootstrapLaunchAgent(options.daemon)) {
    launchedTarget = LAUNCH_AGENT_PLIST
    options.logger?.info(`dsh-gemini bootstrapped LaunchAgent: ${LAUNCH_AGENT_PLIST}`)
    return { online: true, started: true, target: launchedTarget }
  } else {
    const candidates = resolveCandidateTargets(options.daemonAppPath)
    const target = candidates[0]
    if (!target) {
      options.logger?.warn(
        'dsh-gemini XPC daemon is offline and no LaunchAgent or DSH Gemini.app was found; run ./scripts/build-app.sh first.',
      )
      return { online: false, started: false }
    }
    launchedTarget = target.path
    options.logger?.info(`dsh-gemini auto-starting daemon (${target.kind}): ${target.path}`)
    try {
      spawnTarget(target, options.logger)
    } catch (err: unknown) {
      options.logger?.warn(`dsh-gemini failed to launch daemon: ${String(err)}`)
      return { online: false, started: false, target: target.path }
    }
  }

  const deadline = Date.now() + (options.timeoutMs ?? 12_000)
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300))
    if (await probeHealth(options.daemon, 1_500)) {
      return { online: true, started: true, target: launchedTarget }
    }
  }

  options.logger?.warn(
    `dsh-gemini daemon did not become reachable over XPC (${options.daemon.xpcServiceName}) within ${options.timeoutMs ?? 12_000}ms`,
  )
  return { online: false, started: true, target: launchedTarget }
}
