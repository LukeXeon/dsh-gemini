// Zero-dependency native Cordis + Standard Schema v1 Config definition.
// Satisfies both:
// 1. `@deepseek-ai/cordis` `resolveConfig()` via `~standard` (Standard Schema v1).
// 2. `@deepseek-ai/dsh-app-boot` `isNativeConfigSchema()` + `createConfigProjector()` (`cordis_inspect` Config)
//    via the pure-data `Symbol.for('schemastery')` AST graph.

export interface PluginConfig {
  /** Base URL of the local Rust/Tauri DSH Gemini daemon. */
  daemonUrl?: string
  /** Optional bearer token for authenticating with `dsh-gemini-daemon` (defaults to `~/.dsh-gemini/daemon.token`). */
  daemonToken?: string
  /** Optional path to the standalone `DSH Gemini.app` bundle for auto-start. */
  daemonAppPath?: string
  /** Whether to automatically launch `DSH Gemini.app` / daemon when DSH starts. */
  autoStartDaemon?: boolean
  /** Provider route key exposed to DSH's model selector. */
  provider?: string
  /** Server name written into `~/.gemini/config/mcp_config.json`. */
  mcpServerName?: string
  /** Fixed port for the local MCP bridge (0 = ephemeral, fixed avoids unnecessary Gemini restarts). */
  mcpPort?: number
  /** Stable bearer token for MCP auth (persisted in `~/.dsh-gemini/mcp.token` if omitted). */
  mcpToken?: string
  /** Whether to automatically register the MCP server in `~/.gemini/config/mcp_config.json` on startup. */
  autoRegisterMcp?: boolean
  /** Whether archiving a DSH session automatically deletes its bound Gemini sidebar chat. */
  cleanupChatOnArchive?: boolean
  /** Whether rotating to a fresh Gemini chat after DSH history compaction deletes the superseded Gemini chat. */
  cleanupChatOnCompact?: boolean
}

export interface ResolvedPluginConfig {
  daemonUrl: string
  daemonToken?: string
  daemonAppPath?: string
  autoStartDaemon: boolean
  provider: string
  mcpServerName: string
  mcpPort: number
  mcpToken: string
  autoRegisterMcp: boolean
  cleanupChatOnArchive: boolean
  cleanupChatOnCompact: boolean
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
    daemonUrl: raw.daemonUrl ?? 'http://127.0.0.1:41936',
    ...(raw.daemonToken !== undefined ? { daemonToken: raw.daemonToken } : {}),
    ...(raw.daemonAppPath !== undefined ? { daemonAppPath: raw.daemonAppPath } : {}),
    autoStartDaemon: raw.autoStartDaemon ?? true,
    provider: raw.provider ?? 'gemini-desktop',
    mcpServerName: raw.mcpServerName ?? 'dsh',
    mcpPort: raw.mcpPort ?? 41937,
    mcpToken: raw.mcpToken ?? '',
    autoRegisterMcp: raw.autoRegisterMcp ?? true,
    cleanupChatOnArchive: raw.cleanupChatOnArchive ?? true,
    cleanupChatOnCompact: raw.cleanupChatOnCompact ?? true,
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

  const daemonUrl = checkString('daemonUrl', true)
  if (daemonUrl !== undefined) {
    try {
      const parsed = new URL(daemonUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        issues.push({ path: ['daemonUrl'], message: 'daemonUrl must use http:// or https://' })
      }
    } catch {
      issues.push({ path: ['daemonUrl'], message: 'daemonUrl must be a valid URL' })
    }
  }

  const daemonToken = checkString('daemonToken')
  const daemonAppPath = checkString('daemonAppPath')
  const autoStartDaemon = checkBoolean('autoStartDaemon')
  const provider = checkString('provider', true)
  const mcpServerName = checkString('mcpServerName', true)
  const mcpToken = checkString('mcpToken')
  const autoRegisterMcp = checkBoolean('autoRegisterMcp')
  const cleanupChatOnArchive = checkBoolean('cleanupChatOnArchive')
  const cleanupChatOnCompact = checkBoolean('cleanupChatOnCompact')

  let mcpPort: number | undefined
  if (raw.mcpPort !== undefined && raw.mcpPort !== null) {
    if (typeof raw.mcpPort !== 'number' || !Number.isInteger(raw.mcpPort) || raw.mcpPort < 0 || raw.mcpPort > 65535) {
      issues.push({ path: ['mcpPort'], message: 'mcpPort must be an integer between 0 and 65535' })
    } else {
      mcpPort = raw.mcpPort
    }
  }

  if (issues.length > 0) {
    return { issues }
  }

  return {
    value: resolvePluginConfig({
      ...(daemonUrl !== undefined ? { daemonUrl } : {}),
      ...(daemonToken !== undefined ? { daemonToken } : {}),
      ...(daemonAppPath !== undefined ? { daemonAppPath } : {}),
      ...(autoStartDaemon !== undefined ? { autoStartDaemon } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(mcpServerName !== undefined ? { mcpServerName } : {}),
      ...(mcpPort !== undefined ? { mcpPort } : {}),
      ...(mcpToken !== undefined ? { mcpToken } : {}),
      ...(autoRegisterMcp !== undefined ? { autoRegisterMcp } : {}),
      ...(cleanupChatOnArchive !== undefined ? { cleanupChatOnArchive } : {}),
      ...(cleanupChatOnCompact !== undefined ? { cleanupChatOnCompact } : {}),
    }),
  }
}

export const Config: NativeSchemaNode & {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: 'dsh-gemini'
    validate(value: unknown): StandardSchemaResult<ResolvedPluginConfig>
  }
} = {
  ...node(
    'object',
    {
      description: {
        en: 'Gemini Desktop task-mode LLM adapter and native MCP bridge configuration.',
        zh: 'Gemini 桌面版任务模式模型适配器与原生 MCP 桥接配置。',
      },
    },
    {
      daemonUrl: node('string', {
        default: 'http://127.0.0.1:41936',
        min: 1,
        description: {
          en: 'Base HTTP URL of the local DSH Gemini daemon.',
          zh: '本地 DSH Gemini 守护进程的基础 HTTP 地址。',
        },
      }),
      daemonToken: node('string', {
        role: 'secret',
        description: {
          en: 'Optional bearer token for daemon authentication (defaults to ~/.dsh-gemini/daemon.token).',
          zh: '守护进程认证 Bearer Token（默认读取 ~/.dsh-gemini/daemon.token）。',
        },
      }),
      daemonAppPath: node('string', {
        description: {
          en: 'Optional path to standalone DSH Gemini.app bundle for auto-launch.',
          zh: '独立 DSH Gemini.app 应用包路径（用于按需自动拉起）。',
        },
      }),
      autoStartDaemon: node('boolean', {
        default: true,
        description: {
          en: 'Automatically launch DSH Gemini.app when DSH starts if the daemon is offline.',
          zh: 'DSH 启动时若守护进程未在线，自动后台拉起 DSH Gemini.app。',
        },
      }),
      provider: node('string', {
        default: 'gemini-desktop',
        min: 1,
        description: {
          en: 'LLM provider route ID registered in DSH model selector.',
          zh: '注册到 DSH 模型选择器的模型提供方路由标识。',
        },
      }),
      mcpServerName: node('string', {
        default: 'dsh',
        min: 1,
        description: {
          en: 'MCP server key managed in ~/.gemini/config/mcp_config.json.',
          zh: '写入 ~/.gemini/config/mcp_config.json 的 MCP 服务名称。',
        },
      }),
      mcpPort: node('number', {
        default: 41937,
        min: 0,
        max: 65535,
        step: 1,
        description: {
          en: 'Local TCP port for the MCP HTTP bridge (0 selects an ephemeral port).',
          zh: '本地 MCP HTTP 桥接监听端口（0 表示动态随机端口）。',
        },
      }),
      mcpToken: node('string', {
        default: '',
        role: 'secret',
        description: {
          en: 'Optional bearer token for MCP bridge auth (persisted in ~/.dsh-gemini/mcp.token when empty).',
          zh: 'MCP 桥接认证 Bearer Token（留空时自动持久化至 ~/.dsh-gemini/mcp.token）。',
        },
      }),
      autoRegisterMcp: node('boolean', {
        default: true,
        description: {
          en: 'Automatically register the MCP bridge entry in ~/.gemini/config/mcp_config.json.',
          zh: '启动时自动将本地 MCP 桥写入 ~/.gemini/config/mcp_config.json。',
        },
      }),
      cleanupChatOnArchive: node('boolean', {
        default: true,
        description: {
          en: 'Automatically delete the bound Gemini sidebar chat when a DSH session is archived.',
          zh: '在 DSH 中归档会话时，自动回收并删除对应的 Gemini 侧栏对话。',
        },
      }),
      cleanupChatOnCompact: node('boolean', {
        default: true,
        description: {
          en: 'Automatically delete the superseded Gemini sidebar chat after history compaction rotates to a fresh chat.',
          zh: 'DSH 触发上下文压缩并切换至新 Gemini 对话后，自动删除旧的膨胀对话。',
        },
      }),
    },
  ),
  '~standard': {
    version: 1,
    vendor: 'dsh-gemini',
    validate: validatePluginConfig,
  },
}
