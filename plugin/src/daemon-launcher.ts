import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DaemonClient } from './daemon-client.js'
import { DEFAULT_XPC_SERVICE_NAME } from './xpc-binding.js'

const LAUNCH_AGENT_PLIST = join(homedir(), 'Library', 'LaunchAgents', 'io.dsh.gemini-daemon.plist')
const inFlightLaunches = new Map<string, Promise<DaemonLaunchResult>>()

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
    const clamped = Math.max(100, timeoutMs)
    await daemon.health(AbortSignal.timeout(clamped), clamped)
    return true
  } catch {
    return false
  }
}

function runLaunchctl(args: string[], timeoutMs = 4_000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    execFile('/bin/launchctl', args, { timeout: Math.max(200, timeoutMs) }, (err) => {
      resolvePromise(!err)
    })
  })
}

interface LaunchAgentBootstrapResult {
  triggered: boolean
  online: boolean
}

async function tryBootstrapLaunchAgent(
  daemon: DaemonClient,
  deadline: number,
): Promise<LaunchAgentBootstrapResult> {
  if (daemon.xpcServiceName !== DEFAULT_XPC_SERVICE_NAME) {
    return { triggered: false, online: false }
  }
  if (!existsSync(LAUNCH_AGENT_PLIST)) {
    return { triggered: false, online: false }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid === undefined) {
    return { triggered: false, online: false }
  }

  const remaining = () => deadline - Date.now()
  if (remaining() <= 0) {
    return { triggered: false, online: false }
  }

  const bootOk = await runLaunchctl(
    ['bootstrap', `gui/${uid}`, LAUNCH_AGENT_PLIST],
    Math.min(4_000, remaining()),
  )
  if (remaining() > 0 && await probeHealth(daemon, Math.min(2_000, remaining()))) {
    return { triggered: true, online: true }
  }

  let kickOk = false
  if (remaining() > 0) {
    kickOk = await runLaunchctl(
      ['kickstart', `gui/${uid}/io.dsh.gemini-daemon`],
      Math.min(4_000, remaining()),
    )
  }
  if (remaining() > 0 && await probeHealth(daemon, Math.min(2_500, remaining()))) {
    return { triggered: true, online: true }
  }

  return { triggered: bootOk || kickOk, online: false }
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
export function ensureDaemonRunning(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  const serviceKey = options.daemon.xpcServiceName
  const existing = inFlightLaunches.get(serviceKey)
  if (existing) {
    return existing
  }
  const promise = ensureDaemonRunningImpl(options).finally(() => {
    if (inFlightLaunches.get(serviceKey) === promise) {
      inFlightLaunches.delete(serviceKey)
    }
  })
  inFlightLaunches.set(serviceKey, promise)
  return promise
}

async function ensureDaemonRunningImpl(options: DaemonLaunchOptions): Promise<DaemonLaunchResult> {
  const totalTimeoutMs = options.timeoutMs ?? 12_000
  const deadline = Date.now() + totalTimeoutMs
  const remaining = () => deadline - Date.now()

  if (remaining() > 0 && await probeHealth(options.daemon, Math.min(2_500, remaining()))) {
    return { online: true, started: false }
  }

  let launchedTarget: string | undefined
  const bootstrap = await tryBootstrapLaunchAgent(options.daemon, deadline)
  if (bootstrap.online) {
    launchedTarget = LAUNCH_AGENT_PLIST
    options.logger?.info(`dsh-gemini bootstrapped LaunchAgent: ${LAUNCH_AGENT_PLIST}`)
    return { online: true, started: true, target: launchedTarget }
  }
  if (bootstrap.triggered) {
    launchedTarget = LAUNCH_AGENT_PLIST
    options.logger?.info(
      `dsh-gemini triggered LaunchAgent (${LAUNCH_AGENT_PLIST}); waiting for XPC readiness`,
    )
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

  while (Date.now() < deadline) {
    const sleepMs = Math.min(300, Math.max(0, remaining()))
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs))
    }
    if (remaining() <= 0) break
    if (await probeHealth(options.daemon, Math.min(1_500, remaining()))) {
      return { online: true, started: true, target: launchedTarget }
    }
  }

  options.logger?.warn(
    `dsh-gemini daemon did not become reachable over XPC (${options.daemon.xpcServiceName}) within ${totalTimeoutMs}ms`,
  )
  return { online: false, started: true, target: launchedTarget }
}
