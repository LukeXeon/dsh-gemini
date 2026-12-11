import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DaemonClient } from './daemon-client.js'
import type { WebServerLike } from './dsh-types.js'

const MAX_INVOKE_BODY_BYTES = 64 * 1024

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
}

export interface RegisterWebUiOptions {
  daemon: DaemonClient
  getFallbackTokenUsage?: () => unknown
  onResetTokenUsage?: (resetEpoch: number) => void
  onMutate?: () => void
  ensureDaemon?: () => Promise<boolean>
  webUiDir?: string
}

export function resolveDefaultWebUiDir(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const packaged = resolve(here, 'web-ui')
  if (existsSync(join(packaged, 'index.html'))) {
    return packaged
  }
  const repoDev = resolve(here, '..', '..', 'crates', 'daemon', 'web', 'dist')
  if (existsSync(join(repoDev, 'index.html'))) {
    return repoDev
  }
  return packaged
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_INVOKE_BODY_BYTES) {
      throw new Error('Request body too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  const parsed: unknown = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body')
  }
  return parsed as Record<string, unknown>
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asBoolean(value: unknown): boolean {
  return Boolean(value)
}

async function dispatchInvokeCommand(
  cmd: string,
  args: Record<string, unknown>,
  opts: RegisterWebUiOptions,
): Promise<unknown> {
  const { daemon } = opts
  switch (cmd) {
    case 'get_dashboard': {
      try {
        return await daemon.dashboard(AbortSignal.timeout(4_000))
      } catch {
        return {
          status: {
            phase: 'offline',
            message: '未连接到 DSH Gemini 守护进程',
            installed: true,
            running: false,
            hidden: false,
            showWindow: false,
            keepHidden: true,
            virtualDisplay: false,
            axTrusted: false,
            version: null,
            uiLanguage: null,
            taskModeAvailable: null,
            models: [],
            currentModel: null,
            quota: 'unknown',
          },
          telemetry: opts.getFallbackTokenUsage
            ? { tokenUsage: opts.getFallbackTokenUsage() }
            : {},
          xpcService: daemon.xpcServiceName,
        }
      }
    }
    case 'set_window': {
      await daemon.setWindow(asBoolean(args.show))
      opts.onMutate?.()
      return null
    }
    case 'restart_gemini': {
      await daemon.restartGemini()
      opts.onMutate?.()
      return null
    }
    case 'refresh_models': {
      const models = await daemon.refreshModels()
      opts.onMutate?.()
      return models
    }
    case 'select_model': {
      const model = asString(args.model).trim()
      if (!model) throw new Error('missing model')
      const chosen = await daemon.selectModel(model)
      opts.onMutate?.()
      return chosen
    }
    case 'run_selftest': {
      return await daemon.selftest()
    }
    case 'open_accessibility': {
      await daemon.openAccessibility()
      return null
    }
    case 'list_chats': {
      return await daemon.listChats()
    }
    case 'stop_chat': {
      const chatId = asString(args.chatId).trim()
      if (!chatId) throw new Error('missing chatId')
      await daemon.stopChat(chatId)
      opts.onMutate?.()
      return []
    }
    case 'press_card': {
      const chatId = asString(args.chatId).trim()
      const cardKey = asString(args.cardKey)
      const buttonId = asString(args.buttonId).trim()
      if (!chatId || !buttonId) throw new Error('missing chatId or buttonId')
      const ok = await daemon.pressCard(chatId, cardKey, buttonId)
      if (!ok) throw new Error('卡片操作执行失败')
      opts.onMutate?.()
      return null
    }
    case 'delete_chat': {
      const chatId = asString(args.chatId).trim()
      if (!chatId) throw new Error('missing chatId')
      const ok = await daemon.deleteChat(chatId)
      if (!ok) throw new Error('删除对话失败')
      opts.onMutate?.()
      return null
    }
    case 'cleanup_chats': {
      const deleted = await daemon.cleanupChats()
      opts.onMutate?.()
      return deleted
    }
    case 'reset_token_usage': {
      const epoch = await daemon.resetTelemetry()
      opts.onResetTokenUsage?.(epoch)
      opts.onMutate?.()
      return epoch
    }
    case 'repair_mcp_config': {
      const result = await daemon.repairMcpConfig()
      opts.onMutate?.()
      return result
    }
    case 'ensure_daemon': {
      if (!opts.ensureDaemon) {
        throw new Error('当前环境不支持自动拉起后台服务')
      }
      const online = await opts.ensureDaemon()
      if (!online) {
        throw new Error('未能启动 DSH Gemini 后台服务，请检查应用安装状态')
      }
      opts.onMutate?.()
      return { ok: true, online }
    }
    default:
      throw new Error(`Unsupported command: ${cmd}`)
  }
}

function resolveStaticAssetPath(baseDir: string, reqUrl: string): string | null {
  const parsed = new URL(reqUrl, 'http://127.0.0.1')
  let pathname = parsed.pathname
  if (pathname.startsWith('/dsh-gemini/ui')) {
    pathname = pathname.slice('/dsh-gemini/ui'.length)
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const rel = decoded.replace(/^\/+/, '') || 'index.html'
  const root = resolve(baseDir)
  const target = resolve(root, rel)
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    return null
  }
  return target
}

export function registerWebUiRoutes(
  srv: WebServerLike,
  opts: RegisterWebUiOptions,
): () => void {
  const disposeInvoke = srv.register({
    kind: 'exact',
    path: '/dsh-gemini/api/invoke',
    auth: 'required',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      let body: Record<string, unknown>
      try {
        body = await readJsonBody(req)
      } catch (err: unknown) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) })
        return
      }
      const cmd = asString(body.cmd).trim()
      if (!cmd) {
        sendJson(res, 400, { ok: false, error: 'missing cmd' })
        return
      }
      const rawArgs = body.args
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {}
      try {
        const result = await dispatchInvokeCommand(cmd, args, opts)
        sendJson(res, 200, { ok: true, result })
      } catch (err: unknown) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    },
  })

  const disposeUiAssets = srv.register({
    kind: 'prefix',
    path: '/dsh-gemini/ui',
    auth: 'required',
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' })
        res.end()
        return
      }
      const parsed = new URL(req.url || '/dsh-gemini/ui', 'http://127.0.0.1')
      if (parsed.pathname === '/dsh-gemini/ui') {
        res.writeHead(302, {
          location: `/dsh-gemini/ui/${parsed.search}`,
          'cache-control': 'no-store',
        })
        res.end()
        return
      }
      const baseDir = opts.webUiDir ?? resolveDefaultWebUiDir()
      const filePath = resolveStaticAssetPath(baseDir, req.url || '/dsh-gemini/ui/')
      if (!filePath) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Forbidden')
        return
      }
      try {
        const info = await stat(filePath)
        const finalPath = info.isDirectory() ? join(filePath, 'index.html') : filePath
        const data = await readFile(finalPath)
        const ext = extname(finalPath).toLowerCase()
        const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
        const isHtml = ext === '.html'
        res.writeHead(200, {
          'content-type': contentType,
          'content-length': String(data.length),
          'cache-control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        })
        res.end(req.method === 'HEAD' ? undefined : data)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('DSH Gemini Web UI asset not found. Build crates/daemon/web first.')
      }
    },
  })

  return () => {
    disposeUiAssets()
    disposeInvoke()
  }
}
