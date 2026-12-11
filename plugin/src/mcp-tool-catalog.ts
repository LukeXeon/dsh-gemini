import type { AgentPresetScopeLease, DshContext, DshToolDefinition } from './dsh-types.js'
import type { McpBridgeServer, McpToolSchema } from './mcp-bridge.js'

/**
 * Public web search is intentionally omitted from the MCP catalog so Gemini always uses
 * its first-party built-in Google Search (`google:search`) directly without an MCP round-trip.
 */
export function isExcludedFromGeminiMcp(toolName: string): boolean {
  return toolName === 'web_search'
}

export function computeToolsSignature(tools: readonly McpToolSchema[]): string {
  return tools
    .map(t => `${t.name}:${JSON.stringify(t.inputSchema)}`)
    .sort()
    .join('\u0001')
}

export interface McpToolCatalogDeps {
  ctx: DshContext
  getPresetLeases: () => readonly AgentPresetScopeLease[]
  getMcp: () => McpBridgeServer | null
  isDisposed: () => boolean
  onCatalogChanged: () => void
  getActiveSessionIds?: () => readonly string[]
}

interface ActiveTurnToolEntry {
  token: symbol | undefined
  tools: McpToolSchema[]
}

/**
 * Single owner of the dynamic MCP tool catalog projected to Gemini Desktop, including
 * per-turn `options.tools` overrides (cleaned up automatically via `ActiveTurnController.dispose()`).
 */
export class McpToolCatalog {
  private readonly activeTurnTools = new Map<string, ActiveTurnToolEntry>()
  private lastSignature = ''
  private syncTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: McpToolCatalogDeps) {}

  collectTools(): McpToolSchema[] {
    const byName = new Map<string, McpToolSchema>()
    const addAll = (defs: readonly DshToolDefinition[] | undefined) => {
      if (!defs) return
      for (const def of defs) {
        if (!def?.name || isExcludedFromGeminiMcp(def.name) || byName.has(def.name)) continue
        byName.set(def.name, {
          name: def.name,
          description: def.description ?? '',
          inputSchema: def.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
        })
      }
    }

    if (this.activeTurnTools.size > 0) {
      for (const entry of this.activeTurnTools.values()) {
        for (const schema of entry.tools) {
          if (!isExcludedFromGeminiMcp(schema.name) && !byName.has(schema.name)) {
            byName.set(schema.name, schema)
          }
        }
      }
      const activeSids = this.deps.getActiveSessionIds?.() ?? []
      const hasUnrestrictedActiveTurn = activeSids.some(sid => !this.activeTurnTools.has(sid))
      if (!hasUnrestrictedActiveTurn) {
        return [...byName.values()]
      }
    }

    const tryGetAll = (scope?: unknown) => {
      try {
        addAll(this.deps.ctx.tools.getAll(scope))
      } catch {
        // Ignore unavailable or unloaded scopes.
      }
    }

    for (const lease of this.deps.getPresetLeases()) {
      if (lease?.key !== undefined) {
        tryGetAll(lease.key)
      }
    }
    try {
      const agents = this.deps.ctx.agents.list?.() ?? []
      for (const agent of agents) {
        tryGetAll(agent)
      }
    } catch {
      // Ignore if agents.list is unavailable.
    }
    tryGetAll(undefined)
    return [...byName.values()]
  }

  setActiveTurnTools(
    sessionKey: string,
    tools: readonly DshToolDefinition[] | undefined,
    token?: symbol,
  ): void {
    if (!tools) {
      const current = this.activeTurnTools.get(sessionKey)
      if (!current) return
      if (token !== undefined && current.token !== token) return
      this.activeTurnTools.delete(sessionKey)
      this.notifyIfChanged()
      return
    }
    const projected: McpToolSchema[] = []
    for (const def of tools) {
      if (!def?.name || isExcludedFromGeminiMcp(def.name)) continue
      projected.push({
        name: def.name,
        description: def.description ?? '',
        inputSchema: def.parameters ? structuredClone(def.parameters) : { type: 'object', properties: {} },
      })
    }
    this.activeTurnTools.set(sessionKey, { token, tools: projected })
    this.notifyIfChanged()
  }

  isToolAllowedForTurn(activeSid: string, toolName: string): boolean {
    const entry = this.activeTurnTools.get(activeSid) ?? this.activeTurnTools.get('default')
    if (!entry) return true
    return entry.tools.some(t => t.name === toolName)
  }

  syncBaselineSignature(tools: readonly McpToolSchema[]): void {
    this.lastSignature = computeToolsSignature(tools)
  }

  notifyIfChanged(): void {
    const mcp = this.deps.getMcp()
    if (this.deps.isDisposed() || !mcp) return
    const sig = computeToolsSignature(this.collectTools())
    if (sig === this.lastSignature) return
    this.lastSignature = sig
    mcp.notifyToolsListChanged()
    this.deps.onCatalogChanged()
  }

  scheduleSync(): void {
    if (this.deps.isDisposed()) return
    if (this.syncTimer) clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      this.notifyIfChanged()
    }, 80)
    this.syncTimer.unref?.()
  }

  dispose(): void {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer)
      this.syncTimer = null
    }
    this.activeTurnTools.clear()
  }
}
