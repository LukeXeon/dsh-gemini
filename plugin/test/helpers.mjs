/**
 * Test-only XPC transport shim that adapts existing in-process mock daemon handlers
 * to `XpcTransport` so the full adapter/lifecycle regression suite runs without touching
 * the live system LaunchAgent.
 */
export function createHttpBackedXpcTransport(baseUrl, getAuthToken) {
  const headers = (extra) => {
    const tok = getAuthToken?.()?.trim()
    return { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...extra }
  }
  const route = (method, payload) => {
    switch (method) {
      case 'health': return { method: 'GET', path: '/health' }
      case 'models': return { method: 'GET', path: '/models' }
      case 'models_refresh': return { method: 'POST', path: '/models/refresh' }
      case 'models_select': return { method: 'POST', path: '/models/select', body: payload }
      case 'chats_list': return { method: 'GET', path: '/chats' }
      case 'chats_cleanup': return { method: 'POST', path: '/chats/cleanup' }
      case 'chat_stop': return { method: 'POST', path: `/chats/${encodeURIComponent(payload.chatId)}/stop` }
      case 'chat_delete': return { method: 'DELETE', path: `/chats/${encodeURIComponent(payload.chatId)}` }
      case 'chat_press_card': return { method: 'POST', path: `/chats/${encodeURIComponent(payload.chatId)}/card`, body: { cardKey: payload.cardKey, buttonId: payload.buttonId } }
      case 'stop_turn': return { method: 'POST', path: `/turns/${encodeURIComponent(String(payload.turnId))}/cancel` }
      case 'mcp_register': return { method: 'POST', path: '/mcp/register', body: payload }
      case 'window_set': return { method: 'POST', path: '/window', body: payload }
      case 'restart_gemini': return { method: 'POST', path: '/restart' }
      case 'accessibility_open': return { method: 'POST', path: '/accessibility/open' }
      case 'telemetry': return { method: 'POST', path: '/telemetry', body: payload }
      case 'telemetry_reset': return { method: 'POST', path: '/telemetry/reset' }
      case 'selftest': return { method: 'POST', path: '/selftest' }
      default: throw new Error(`unknown test XPC method: ${method}`)
    }
  }
  return {
    serviceName: 'io.deepgemini.daemon.xpc.test',
    async request(method, payloadJson, timeoutMs) {
      const payload = payloadJson ? JSON.parse(payloadJson) : {}
      const r = route(method, payload)
      const res = await fetch(`${baseUrl}${r.path}`, {
        method: r.method,
        headers: headers(r.body !== undefined ? { 'content-type': 'application/json' } : undefined),
        ...(r.body !== undefined ? { body: JSON.stringify(r.body) } : {}),
        ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
      })
      if (!res.ok) throw new Error(`XPC ${method} failed: HTTP ${res.status}`)
      return await res.text()
    },
    async openStream(method, payloadJson, timeoutMs) {
      if (method !== 'send_turn') throw new Error(`unexpected stream method: ${method}`)
      const ac = new AbortController()
      const res = await fetch(`${baseUrl}/turns`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/json', accept: 'text/event-stream' }),
        body: payloadJson,
        signal: timeoutMs ? AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]) : ac.signal,
      })
      if (!res.ok || !res.body) throw new Error(`XPC send_turn failed: HTTP ${res.status}`)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const queue = []
      let closed = false
      const parseFrame = (frame) => {
        const dataLines = frame
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
        return dataLines.length > 0 ? dataLines.join('\n') : null
      }
      return {
        initialReply: JSON.stringify({ ok: true }),
        async nextEvent() {
          while (queue.length === 0) {
            if (closed) return null
            let chunk
            try {
              chunk = await reader.read()
            } catch (err) {
              if (closed || err?.name === 'AbortError') return null
              throw err
            }
            const { done, value } = chunk
            if (done) {
              buffer += decoder.decode().replace(/\r\n/g, '\n')
              if (buffer.trim()) {
                const ev = parseFrame(buffer)
                buffer = ''
                if (ev) return ev
              }
              return null
            }
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
            let idx = buffer.indexOf('\n\n')
            while (idx !== -1) {
              const frame = buffer.slice(0, idx)
              buffer = buffer.slice(idx + 2)
              idx = buffer.indexOf('\n\n')
              const ev = parseFrame(frame)
              if (ev) queue.push(ev)
            }
          }
          return queue.shift() ?? null
        },
        close() {
          if (closed) return
          closed = true
          try { Promise.resolve(reader.cancel()).catch(() => {}) } catch {}
          try { ac.abort() } catch {}
        },
      }
    },
    close() {},
  }
}

/**
 * Lightweight mock XPC transport that captures `mcp_register` negotiations
 * ({ serverUrl, token, serverName }) without requiring an HTTP mock daemon.
 */
export function createMcpCaptureXpcTransport(overrides = {}) {
  const registrations = []
  return {
    registrations,
    transport: {
      serviceName: 'io.deepgemini.daemon.xpc.test',
      async request(method, payloadJson) {
        const payload = payloadJson ? JSON.parse(payloadJson) : {}
        if (overrides[method]) {
          return JSON.stringify(await overrides[method](payload, registrations))
        }
        if (method === 'mcp_register') {
          registrations.push(payload)
          return JSON.stringify({ changed: false, restarted: false })
        }
        if (method === 'health') {
          return JSON.stringify({
            phase: 'ready', models: [],
            mcpConfig: { registered: registrations.length > 0, configuredUrl: registrations.at(-1)?.serverUrl },
          })
        }
        if (method === 'models') {
          return JSON.stringify({ phase: 'ready', models: [], currentModel: null })
        }
        if (method === 'telemetry') {
          return JSON.stringify({ ok: true, resetEpoch: 0, mcpPeerRegistered: registrations.length > 0 })
        }
        return JSON.stringify({ ok: true })
      },
      async openStream() {
        throw new Error('openStream not implemented in capture transport')
      },
      close() {},
    },
  }
}
