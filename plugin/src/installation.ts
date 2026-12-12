import { homedir } from 'node:os'
import { join } from 'node:path'

export const DATA_DIR = join(homedir(), '.deepgemini')
export const LAUNCH_AGENT_LABEL = 'io.deepgemini.daemon'
