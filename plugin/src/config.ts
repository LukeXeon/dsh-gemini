// Zero-dependency native Cordis + Standard Schema v1 Config definition.
// Satisfies both:
// 1. `@deepseek-ai/cordis` `resolveConfig()` via `~standard` (Standard Schema v1).
// 2. `@deepseek-ai/dsh-app-boot` `isNativeConfigSchema()` + `createConfigProjector()` (`cordis_inspect` Config)
//    via the pure-data `Symbol.for('schemastery')` AST graph.

import { defaultConnectorName } from './installation.js'

export interface PluginConfig {
  /** Optional path to the standalone `DeepGemini.app` bundle for auto-start fallback. */
  daemonAppPath?: string
  /** Whether to automatically launch `DeepGemini.app` / daemon when DSH starts. */
  autoStartDaemon?: boolean
  /** Provider route key exposed to DSH's model selector. */
  provider?: string
  /** Unique display name of the Gemini local connector. */
  mcpServerName?: string
  /** Whether to automatically register the MCP server in Gemini on startup. */
  autoRegisterMcp?: boolean
  /** Whether archiving a DSH session automatically deletes its bound Gemini sidebar chat. */
  cleanupChatOnArchive?: boolean
}

export interface ResolvedPluginConfig {
  daemonAppPath?: string
  autoStartDaemon: boolean
  provider: string
  mcpServerName: string
  autoRegisterMcp: boolean
  cleanupChatOnArchive: boolean
}

export interface StandardSchemaIssue {
  readonly message: string
  readonly path?: readonly PropertyKey[]
}

export type StandardSchemaResult<T> =
  | { readonly value: T; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] }

export interface NativeSchemaNode {
  readonly [key: symbol]: unknown
  readonly type: 'object' | 'string' | 'number' | 'boolean'
  readonly meta: {
    readonly default?: unknown
    readonly description?: string | Readonly<Record<string, string>>
    readonly role?: string
    readonly min?: number
    readonly max?: number
    readonly step?: number
    readonly required?: boolean
  }
  readonly dict?: Readonly<Record<string, NativeSchemaNode>>
}

const SCHEMASTERY_SYMBOL = Symbol.for('schemastery')

function node(
  type: NativeSchemaNode['type'],
  meta: NativeSchemaNode['meta'],
  dict?: Readonly<Record<string, NativeSchemaNode>>,
): NativeSchemaNode {
  return {
    [SCHEMASTERY_SYMBOL]: true,
    type,
    meta,
    ...(dict ? { dict } : {}),
  }
}

export function resolvePluginConfig(raw: PluginConfig = {}): ResolvedPluginConfig {
  return {
    ...(raw.daemonAppPath !== undefined ? { daemonAppPath: raw.daemonAppPath } : {}),
    autoStartDaemon: raw.autoStartDaemon ?? true,
    provider: raw.provider ?? 'gemini-desktop',
    mcpServerName: raw.mcpServerName ?? defaultConnectorName(),
    autoRegisterMcp: raw.autoRegisterMcp ?? true,
    cleanupChatOnArchive: raw.cleanupChatOnArchive ?? true,
  }
}

export function validatePluginConfig(input: unknown): StandardSchemaResult<ResolvedPluginConfig> {
  if (input === undefined || input === null) {
    return { value: resolvePluginConfig({}) }
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [{ message: 'Config must be a plain object' }] }
  }
  const raw = input as Record<string, unknown>
  const issues: StandardSchemaIssue[] = []

  const checkString = (key: string, nonEmpty = false): string | undefined => {
    const val = raw[key]
    if (val === undefined || val === null) return undefined
    if (typeof val !== 'string') {
      issues.push({ path: [key], message: `${key} must be a string` })
      return undefined
    }
    if (nonEmpty && val.trim().length === 0) {
      issues.push({ path: [key], message: `${key} must be a non-empty string` })
      return undefined
    }
    return val
  }

  const checkBoolean = (key: string): boolean | undefined => {
    const val = raw[key]
    if (val === undefined || val === null) return undefined
    if (typeof val !== 'boolean') {
      issues.push({ path: [key], message: `${key} must be a boolean` })
      return undefined
    }
    return val
  }

  const daemonAppPath = checkString('daemonAppPath')
  const autoStartDaemon = checkBoolean('autoStartDaemon')
  const provider = checkString('provider', true)
  const mcpServerName = checkString('mcpServerName', true)
  const autoRegisterMcp = checkBoolean('autoRegisterMcp')
  const cleanupChatOnArchive = checkBoolean('cleanupChatOnArchive')

  if (issues.length > 0) {
    return { issues }
  }

  return {
    value: resolvePluginConfig({
      ...(daemonAppPath !== undefined ? { daemonAppPath } : {}),
      ...(autoStartDaemon !== undefined ? { autoStartDaemon } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(mcpServerName !== undefined ? { mcpServerName } : {}),
      ...(autoRegisterMcp !== undefined ? { autoRegisterMcp } : {}),
      ...(cleanupChatOnArchive !== undefined ? { cleanupChatOnArchive } : {}),
    }),
  }
}

export const Config: NativeSchemaNode & {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: 'deepgemini'
    validate(value: unknown): StandardSchemaResult<ResolvedPluginConfig>
  }
} = {
  ...node(
    'object',
    {
      description: {
        en: 'Zero-configuration DeepGemini task-mode LLM adapter and native MCP bridge.',
        zh: '零配置 Gemini 桌面版任务模式模型适配器与原生 MCP 桥接。',
      },
    },
    {},
  ),
  '~standard': {
    version: 1,
    vendor: 'deepgemini',
    validate: validatePluginConfig,
  },
}
