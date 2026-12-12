import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Match the native daemon. Existing session snapshots and the daemon lock
// must stay in the same directory during a rolling upgrade.
export function dataDir(home = homedir()): string {
  const current = join(home, '.deepgemini')
  const legacy = join(home, '.dsh-gemini')
  return !existsSync(current) && existsSync(legacy) ? legacy : current
}

export function launchAgentLabel(home = homedir()): string {
  const dir = join(home, 'Library', 'LaunchAgents')
  const legacy = 'io.dsh.gemini-daemon'
  const current = 'io.deepgemini.daemon'
  return !existsSync(join(dir, current + '.plist')) && existsSync(join(dir, legacy + '.plist'))
    ? legacy : current
}

/** Reuse the existing MCP application without requiring a profile overlay.
 * The daemon independently checks the stored command before using the ID. */
export function defaultConnectorName(home = homedir()): string {
  try {
    const id = readFileSync(join(dataDir(home), 'connector-id'), 'utf8').trim()
    if (/^dsh-[a-f0-9]+$/i.test(id)) return 'dsh'
    if (/^dshbridge-[a-f0-9]+$/i.test(id)) return 'DshBridge'
  } catch {
    // No prior enrollment on a clean install.
  }
  return 'DeepGemini'
}
