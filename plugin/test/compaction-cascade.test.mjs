import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  FreeAuxClient,
  buildCompactionOpenAiMessages,
  sanitizeCompactionOutput,
} from '../dist/aux-llm.js'
import {
  buildAdvancedLocalCompactionSummary,
  isNativeCompactorAvailable,
  tokenizeHybrid,
} from '../dist/local-compactor.js'
import { archiveCompactionTranscript } from '../dist/compaction-archive.js'
import { GeminiDesktopAdapter } from '../dist/adapter.js'
import { runCompactionStream } from '../dist/auxiliary-local.js'
import { SessionSyncStore } from '../dist/session-sync.js'
import { SessionTitleTracker } from '../dist/title-tracker.js'
import { TokenUsageTracker } from '../dist/tokenizer.js'
import { SessionTurnQueue, TurnBridgeRegistry, TurnConcurrencyGate } from '../dist/turn-bridge.js'

async function collectStream(iterable) {
  const out = []
  for await (const chunk of iterable) {
    out.push(chunk)
  }
  return out
}

async function startMockServer(handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

test('FreeAuxClient: Tier 1 host free provider succeeds and strips <think> blocks', async () => {
  const calls = []
  const hostLlm = {
    registerAdapter: () => () => {},
    listProviders: () => [{ id: 'gemini-desktop', name: 'Gemini' }, { id: 'our-free-model', name: 'Free' }],
    listModels: async () => [{ provider: 'our-free-model', id: 'deepseek-v4.1-flash-free', name: 'DS' }],
    async *stream(opts) {
      calls.push(opts)
      yield { type: 'text-delta', index: 0, text: '<think>planning summary</think>\n### Checkpoint\nPreserved all constraints, edited plugin/src/aux-llm.ts, and passed tests.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }

  const client = new FreeAuxClient({ hostLlm, endpoints: [] })
  const out = await client.completeCompaction({
    provider: 'gemini-desktop',
    model: 'gemini-desktop',
    purpose: 'compaction',
    messages: [{ role: 'user', content: 'Please fix the compaction deadlock without adding config.' }],
  })

  assert.equal(out.ok, true)
  assert.match(out.source, /^host:our-free-model:/)
  assert.doesNotMatch(out.text, /<think>/)
  assert.match(out.text, /Preserved all constraints/)
  assert.equal(calls.length, 1)
})

test('FreeAuxClient: cascades across failing HTTP endpoints, promotes healthy one, and rejects HTML/short garbage', async () => {
  const hits = []
  const server = await startMockServer(async (req, res) => {
    hits.push(req.url)
    if (req.url === '/rate-limited') {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '30' })
      res.end(JSON.stringify({ error: 'FREE_LIMIT Retry after 30s' }))
      return
    }
    if (req.url === '/html-garbage') {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<!doctype html><html><body>Cloudflare challenge</body></html>')
      return
    }
    if (req.url === '/too-short') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '### 压缩检查点\n- 严禁修改现有公开 API。\n' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '- 已完成 local-compactor.ts 与单元测试验证。' } }] })}\n\n`)
    res.write('data: [DONE]\n\n')
    res.end()
  })

  try {
    const client = new FreeAuxClient({
      endpointTimeoutMs: 3_000,
      hedgeDelayMs: 0,
      endpoints: [
        { name: 'ep-429', url: `${server.url}/rate-limited`, model: 'm1', stream: false },
        { name: 'ep-html', url: `${server.url}/html-garbage`, model: 'm2', stream: false },
        { name: 'ep-short', url: `${server.url}/too-short`, model: 'm3', stream: false },
        { name: 'ep-ok', url: `${server.url}/healthy-sse`, model: 'm4', stream: true },
      ],
    })

    const res1 = await client.completeCompaction({
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      messages: [{ role: 'user', content: 'Summarize session state' }],
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.source, 'ep-ok')
    assert.match(res1.text, /压缩检查点/)

    // Second call should hit promoted healthy endpoint immediately.
    hits.length = 0
    const res2 = await client.completeCompaction({
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      messages: [{ role: 'user', content: 'Summarize again' }],
    })
    assert.equal(res2.ok, true)
    assert.deepEqual(hits, ['/healthy-sse'])
  } finally {
    await server.close()
  }
})

test('FreeAuxClient: OpenCode runner lane works and falls through on error', async () => {
  const runnerCalls = []
  const client = new FreeAuxClient({
    endpointTimeoutMs: 2_000,
    hedgeDelayMs: 50,
    openCodeRunner: {
      isAvailable: () => true,
      getModels: () => ['deepseek-v4.1-flash-free'],
      async complete(input) {
        runnerCalls.push(input.model)
        return {
          status: 200,
          text: '<think>reasoning</think>\n### OpenCode Checkpoint\n1. Never kill daemon.\n2. Updated aux-llm.ts and local-compactor.ts successfully.',
        }
      },
    },
    kiloBaseUrl: 'http://127.0.0.1:1',
    pollinationsUrl: 'http://127.0.0.1:1',
  })

  const out = await client.completeCompaction({
    provider: 'gemini-desktop',
    model: 'gemini-desktop',
    purpose: 'compaction',
    sessionId: 'sess-oc-1',
    messages: [{ role: 'user', content: 'Compact this coding session.' }],
  })
  assert.equal(out.ok, true)
  assert.equal(out.source, 'opencode:deepseek-v4.1-flash-free')
  assert.match(out.text, /OpenCode Checkpoint/)
  assert.equal(runnerCalls[0], 'deepseek-v4.1-flash-free')
})

test('GeminiDesktopAdapter busy compaction: uses FreeAuxClient first, falls back to upgraded local compactor when free pool fails', async () => {
  const server = await startMockServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: '### 忙时免费模型检查点\n- 约束：严禁改动线上配置。\n- 进展：已完成 daemon 排查，下一步运行全量测试。',
        },
      }],
    }))
  })

  try {
    const fakeDaemon = {
      sendTurnStream() {
        throw new Error('Daemon should not be called on unbound/busy compaction')
      },
    }
    const registry = new TurnBridgeRegistry()

    // Case 1: FreeAuxClient healthy -> returns free LLM summary without touching daemon.
    const adapterWithFree = new GeminiDesktopAdapter(
      fakeDaemon,
      registry,
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      {
        freeAuxClient: new FreeAuxClient({
          endpoints: [{ name: 'mock-free', url: server.url, model: 'free-1', stream: false }],
          endpointTimeoutMs: 2_000,
        }),
      },
    )

    const chunks1 = await collectStream(adapterWithFree.stream({
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'unbound-session-1',
      messages: [
        { role: 'user', content: '严禁修改数据库结构，请帮我重构登录模块。' },
      ],
    }))
    const text1 = chunks1.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(text1, /忙时免费模型检查点/)
    adapterWithFree.dispose()

    // Case 2: All free endpoints fail -> degrades seamlessly to upgraded local-compactor.ts.
    const adapterWithBrokenFree = new GeminiDesktopAdapter(
      fakeDaemon,
      registry,
      () => undefined,
      'dsh',
      undefined,
      undefined,
      undefined,
      {
        freeAuxClient: new FreeAuxClient({
          endpoints: [{ name: 'dead-free', url: 'http://127.0.0.1:1/dead', model: 'm', stream: false }],
          endpointTimeoutMs: 500,
        }),
      },
    )

    const chunks2 = await collectStream(adapterWithBrokenFree.stream({
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'unbound-session-2',
      messages: [
        { role: 'user', content: '严禁添加任何配置项，所有行为必须全自动回退。请修复 crates/daemon/src/api.rs 的超时问题。' },
        {
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'tc1', name: 'edit', arguments: JSON.stringify({ file_path: 'crates/daemon/src/api.rs' }) },
            { type: 'text', text: '已定位到 XPC 心跳超时根因并修复了 crates/daemon/src/api.rs 中的重连逻辑。' },
          ],
        },
        { role: 'tool', toolCallId: 'tc1', isError: true, content: '[exit code: 1]\nerror[E0308]: mismatched types in api.rs:42' },
      ],
    }))
    const text2 = chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    assert.match(text2, /### 硬性约束与用户偏好/)
    assert.match(text2, /严禁添加任何配置项/)
    assert.match(text2, /crates\/daemon\/src\/api\.rs.*已修改/)
    assert.match(text2, /### 近期报错与异常输出/)
    assert.match(text2, /E0308/)
    adapterWithBrokenFree.dispose()
  } finally {
    await server.close()
  }
})

test('local-compactor: hybrid CJK + code identifier tokenizer works accurately', () => {
  const tokens = tokenizeHybrid('请修复 buildAdvancedLocalCompactionSummary 和 snake_case_helper 在中文分词里的边界问题')
  assert.ok(tokens.includes('buildadvancedlocalcompactionsummary'))
  assert.ok(tokens.includes('compaction'))
  assert.ok(tokens.includes('helper'))
  assert.ok(tokens.some(t => /中文|分词|边界/.test(t)))
})

test('local-compactor: preserves early constraints, deduplicates repetitive turns, enforces budget, and runs fast', () => {
  const messages = [
    {
      role: 'user',
      content: '第一条硬约束：严禁直接 kill 正在运行的 dsh-gemini-daemon 进程。同时我们必须保持零配置自动回退，不要增加任何设置开关。',
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 't1', name: 'read', arguments: JSON.stringify({ file_path: 'plugin/src/auxiliary-local.ts' }) },
        { type: 'text', text: '已分析 plugin/src/auxiliary-local.ts 的忙闲分流路径，确认会话互斥锁在忙时会导致死锁。' },
      ],
    },
  ]

  // Inject 40 repetitive intermediate status chatter turns to test deduplication & submodular coverage.
  for (let i = 0; i < 40; i++) {
    messages.push({
      role: 'user',
      content: `请继续检查第 ${i} 批日志，确认构建状态和构建输出是否正常。`,
    })
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `正在检查第 ${i} 批日志，目前构建输出正常，没有发现异常。` },
      ],
    })
  }

  messages.push({
    role: 'assistant',
    content: [
      { type: 'tool-call', id: 't2', name: 'write', arguments: JSON.stringify({ file_path: 'plugin/src/local-compactor.ts' }) },
      { type: 'text', text: '已完成基于 Intl.Segmenter、minisearch BM25+ 和 graphology PageRank 的本地压缩引擎，所有单测通过。' },
    ],
  })

  const start = performance.now()
  const summary = buildAdvancedLocalCompactionSummary(messages, { maxChars: 2_400 })
  const elapsedMs = performance.now() - start

  assert.ok(elapsedMs < 200, `Expected local compactor < 200ms, got ${elapsedMs.toFixed(1)}ms`)
  assert.ok(summary.length <= 2_410, `Expected summary within budget, got ${summary.length}`)
  // Early side constraint MUST survive 80+ intermediate messages.
  assert.match(summary, /严禁直接 kill/)
  assert.match(summary, /保持零配置自动回退/)
  // Modified file should be prioritized and tagged.
  assert.match(summary, /plugin\/src\/local-compactor\.ts.*已修改/)
  // Repetitive chatter should be deduplicated (not repeated dozens of times).
  const repeatMatches = summary.match(/正在检查第 \d+ 批日志/g) ?? []
  assert.ok(repeatMatches.length <= 3, `Expected repetitive chatter to be deduplicated, got ${repeatMatches.length}`)
})

test('local-compactor (Direction A): extracts apply_patch files, todo_write board, disambiguates resolved errors, handles string assistant, and appends readable archive hint', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-compact-archive-test-'))
  try {
    const messages = [
      {
        role: 'user',
        content: '请用 apply_patch 升级本地压缩器，不要破坏现有 MCP 协议契约。',
      },
      {
        role: 'assistant',
        content: '收到，我将同时解析 apply_patch 文件变更、todo_write 任务板并做报错消歧。',
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            id: 'call_todo',
            name: 'todo_write',
            arguments: JSON.stringify({
              todos: [
                { content: '安装 graphology-communities-louvain', status: 'completed' },
                { content: '升级 local-compactor.ts 算法', status: 'in_progress' },
                { content: '推送代码到远端', status: 'pending' },
              ],
            }),
          },
          {
            type: 'tool-call',
            id: 'call_patch',
            name: 'apply_patch',
            arguments: JSON.stringify({
              input: [
                '*** Begin Patch',
                '*** Add File: plugin/src/compaction-archive.ts',
                '+export const ok = true',
                '*** Update File: plugin/src/local-compactor.ts',
                '@@',
                '-old',
                '+new',
                '*** Delete File: plugin/src/obsolete.ts',
                '*** End Patch',
              ].join('\n'),
            }),
          },
          {
            type: 'tool-call',
            id: 'call_build_fail',
            name: 'bash',
            arguments: JSON.stringify({ command: 'cd plugin && pnpm build' }),
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_build_fail',
        isError: true,
        content: 'src/mcp-bridge.ts(387,50): error TS2345: Type mismatch\n[exit code: 2]',
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            id: 'call_build_ok',
            name: 'bash',
            arguments: JSON.stringify({ command: 'cd plugin && pnpm build' }),
          },
          {
            type: 'tool-call',
            id: 'call_lint_fail',
            name: 'bash',
            arguments: JSON.stringify({ command: './scripts/lint.sh' }),
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_build_ok',
        isError: false,
        content: 'built in 266ms\n[exit code: 0]',
      },
      {
        role: 'tool',
        toolCallId: 'call_lint_fail',
        isError: true,
        content: 'clippy error: unused variable x\n[exit code: 1]',
      },
    ]

    const archiveInfo = archiveCompactionTranscript(messages, 'sess_dir_a', { baseDir: tempDir, now: 1700000000000 })
    assert.ok(archiveInfo, 'archiveCompactionTranscript should write archive file')
    assert.equal(existsSync(archiveInfo.path), true)
    const archiveText = readFileSync(archiveInfo.path, 'utf8')
    assert.match(archiveText, /TS2345: Type mismatch/)
    assert.match(archiveText, /compaction-archive\.ts/)

    const summary = buildAdvancedLocalCompactionSummary(messages, { maxChars: 4_000, archiveInfo })
    assert.match(summary, /### 当前任务进度/)
    assert.match(summary, /\[x\] 安装 graphology-communities-louvain/)
    assert.match(summary, /\[\/\] 升级 local-compactor\.ts 算法/)
    assert.match(summary, /\[ \] 推送代码到远端/)
    assert.match(summary, /plugin\/src\/compaction-archive\.ts.*新增/)
    assert.match(summary, /plugin\/src\/local-compactor\.ts.*已修改/)
    assert.match(summary, /plugin\/src\/obsolete\.ts.*已删除/)
    // Resolved build error should be superseded; unresolved lint error must remain visible.
    assert.doesNotMatch(summary, /TS2345/)
    assert.match(summary, /clippy error: unused variable x/)
    // String-content assistant message must not be skipped.
    assert.match(summary, /解析 apply_patch 文件变更/)
    // Archive lookup hint must include the exact readable file path and grep/read guidance.
    assert.match(summary, /### 完整历史归档（按需回查）/)
    assert.ok(summary.includes(archiveInfo.path))
    assert.match(summary, /grep.*read/i)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('buildCompactionOpenAiMessages & sanitizeCompactionOutput enforce bounds and strip think blocks', () => {
  const hugeMessages = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Turn ${i}: ${'x'.repeat(1_500)}`,
  }))
  const built = buildCompactionOpenAiMessages('System compaction instructions', hugeMessages, 8_000)
  const totalLen = built.reduce((acc, m) => acc + m.content.length, 0)
  assert.ok(totalLen <= 8_800)
  assert.ok(built.some(m => m.content.includes('omitted for compaction budget')))

  assert.equal(sanitizeCompactionOutput('<think>abc</think>short'), undefined)
  assert.equal(sanitizeCompactionOutput('<!doctype html><html>error</html>'), undefined)
  const valid = sanitizeCompactionOutput(
    '<think>internal</think>\n### Summary\nCompleted busy-path compaction migration with full test coverage.',
  )
  assert.match(valid, /^### Summary/)
})

test('runCompactionStream: emits block-end and finishError when stream errors or truncates after opening text block', async () => {
  const boundMessages = [
    { role: 'user', content: '严禁修改数据库结构，请继续完成重构。' },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '好的，已完成第一步。' }],
      source: {
        replayState: { response: { geminiChatId: 'chat-bound-1', syncedCount: 2 } },
      },
    },
  ]

  // Case 1: ev.type === 'error' after streaming partial text -> must NOT return finish stop
  let stopTurnCalls = 0
  let onTurnCompleteCalls = 0
  const tracker1 = new TokenUsageTracker()
  const chunksErr = await collectStream(runCompactionStream(
    {
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'sess-compact-err',
      messages: boundMessages,
    },
    {
      daemon: {
        async *sendTurnStream() {
          yield { type: 'observation', markdown: 'Partial summary before crash' }
          yield { type: 'error', message: 'XPC stream disconnected' }
        },
        async stopTurn() {
          stopTurnCalls += 1
        },
      },
      syncStore: new SessionSyncStore(),
      titleTracker: new SessionTitleTracker(),
      sessionQueue: new SessionTurnQueue(),
      concurrencyGate: new TurnConcurrencyGate(4),
      tokenTracker: tracker1,
      lastKnownModel: 'Gemini 3.1 Pro',
      onTurnComplete: () => {
        onTurnCompleteCalls += 1
      },
    },
  ))

  assert.ok(chunksErr.some(c => c.type === 'block-start'))
  assert.ok(chunksErr.some(c => c.type === 'block-end'))
  const finishErr = chunksErr.find(c => c.type === 'finish')
  assert.equal(finishErr?.reason?.kind, 'error')
  assert.match(finishErr?.reason?.failure?.message ?? '', /XPC stream disconnected/)
  assert.equal(stopTurnCalls, 1)
  assert.equal(onTurnCompleteCalls, 0)
  assert.equal(tracker1.getStats().turns, 0)

  // Case 2: Stream ends cleanly without 'done' event after emitting partial text -> must return finishError
  const chunksTrunc = await collectStream(runCompactionStream(
    {
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'sess-compact-trunc',
      messages: boundMessages,
    },
    {
      daemon: {
        async *sendTurnStream() {
          yield { type: 'observation', markdown: 'Half-written checkpoint...' }
        },
        async stopTurn() {},
      },
      syncStore: new SessionSyncStore(),
      titleTracker: new SessionTitleTracker(),
      sessionQueue: new SessionTurnQueue(),
      concurrencyGate: new TurnConcurrencyGate(4),
      lastKnownModel: 'Gemini 3.1 Pro',
    },
  ))

  assert.ok(chunksTrunc.some(c => c.type === 'block-end'))
  const finishTrunc = chunksTrunc.find(c => c.type === 'finish')
  assert.equal(finishTrunc?.reason?.kind, 'error')

  // Case 3: Error BEFORE any text block opened -> falls back to deterministic local compactor with finish stop
  const chunksFallback = await collectStream(runCompactionStream(
    {
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'sess-compact-fallback',
      messages: boundMessages,
    },
    {
      daemon: {
        async *sendTurnStream() {
          yield { type: 'error', message: 'chat not found in sidebar' }
        },
        async stopTurn() {},
      },
      syncStore: new SessionSyncStore(),
      titleTracker: new SessionTitleTracker(),
      sessionQueue: new SessionTurnQueue(),
      concurrencyGate: new TurnConcurrencyGate(4),
      lastKnownModel: 'Gemini 3.1 Pro',
    },
  ))

  const finishFallback = chunksFallback.find(c => c.type === 'finish')
  assert.equal(finishFallback?.reason?.kind, 'stop')
  const fallbackText = chunksFallback.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(fallbackText, /严禁修改数据库结构/)

  // Case 4: Successful compaction records tokens without bumping session watermark
  const trackerOk = new TokenUsageTracker()
  const chunksOk = await collectStream(runCompactionStream(
    {
      provider: 'gemini-desktop',
      model: 'gemini-desktop',
      purpose: 'compaction',
      sessionId: 'sess-compact-ok',
      messages: boundMessages,
    },
    {
      daemon: {
        async *sendTurnStream() {
          yield { type: 'done', reason: 'completed', markdown: '### Complete Checkpoint\nAll tasks summarized.' }
        },
        async stopTurn() {},
      },
      syncStore: new SessionSyncStore(),
      titleTracker: new SessionTitleTracker(),
      sessionQueue: new SessionTurnQueue(),
      concurrencyGate: new TurnConcurrencyGate(4),
      tokenTracker: trackerOk,
      lastKnownModel: 'Gemini 3.1 Pro',
    },
  ))

  const finishOk = chunksOk.find(c => c.type === 'finish')
  assert.equal(finishOk?.reason?.kind, 'stop')
  assert.equal(trackerOk.getStats().turns, 1)
  assert.equal(trackerOk.getSessionWatermark('sess-compact-ok'), undefined)
})

test('local-compactor: Rust native N-API compactor is loaded and compacts multi-topic long conversations fast', () => {
  assert.equal(isNativeCompactorAvailable(), true, 'Expected Rust native compactor exported by dsh-gemini-xpc.node')

  const messages = [
    {
      role: 'user',
      content: '规则：严禁暴露内部 API key，必须保持 Rust 原生压缩与 TS 回退零配置自动切换。',
    },
    {
      role: 'assistant',
      content: '话题一（数据库迁移）：已完成 PostgreSQL schema v12 索引迁移脚本 `migrations/012_add_idx.sql`，消除了慢查询。',
    },
    {
      role: 'assistant',
      content: '话题二（鉴权模块）：修复了 `auth/jwt_verifier.rs` 中的时钟偏移校验 bug，补充了 12 个单测。',
    },
    {
      role: 'assistant',
      content: '话题三（前端渲染）：重构了 `web/src/TraceTable.tsx` 的虚拟滚动与取消标签展示。',
    },
  ]

  for (let i = 0; i < 120; i++) {
    messages.push({
      role: 'assistant',
      content: `第 ${i} 轮常规心跳巡检完成，当前服务状态健康，延迟稳定在正常范围内。`,
    })
  }

  const start = performance.now()
  const summary = buildAdvancedLocalCompactionSummary(messages, {
    maxChars: 2_800,
    archiveInfo: {
      path: '/tmp/dsh-gemini-compaction/sess_native/compact-1.md',
      messageCount: messages.length,
      lineCount: 400,
    },
  })
  const elapsedMs = performance.now() - start

  assert.ok(elapsedMs < 1_000, `Expected Rust native compactor < 1000ms, got ${elapsedMs.toFixed(1)}ms`)
  assert.match(summary, /严禁暴露内部 API key/)
  assert.match(summary, /012_add_idx\.sql/)
  assert.match(summary, /jwt_verifier\.rs/)
  assert.match(summary, /TraceTable\.tsx/)
  assert.match(summary, /\/tmp\/dsh-gemini-compaction\/sess_native\/compact-1\.md/)
  const heartbeatRepeats = summary.match(/常规心跳巡检完成/g) ?? []
  assert.ok(heartbeatRepeats.length <= 2, `Expected repetitive heartbeat deduplicated, got ${heartbeatRepeats.length}`)
})
